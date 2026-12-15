// Propuestas de cobro: se guardan como borrador y nunca se envían aquí.
import { createHash } from "node:crypto";
import { type Charge, formatPesos, type Patient } from "@encorto/domain";
import type { ChatTask } from "../../ports/operator-chat-store.js";
import type { PaymentStore } from "../../ports/payment-store.js";
import type { OperationContext } from "../context.js";
import type { OperationOf } from "../operation.js";

/** Resumen de un borrador para que la operadora confirme destinatario, importe y cita. */
export function describeDraft(c: Charge): string {
  const deposit = c.depositMinor
    ? ` (anticipo $${formatPesos(c.depositMinor)})`
    : "";
  return `*${c.patient.alias}* · ${formatPhone(c.patient.phone)} · *$${formatPesos(c.amountMinor)}*${deposit} · ${formatWhen(c.appointmentAt)} · ${c.concept}`;
}

/** 5512345678 → 55 1234 5678 */
export const formatPhone = (phone: string) =>
  phone.replace(/^(\d{2})(\d{4})(\d{4})$/, "$1 $2 $3");

const when = new Intl.DateTimeFormat("es-MX", {
  timeZone: "America/Mexico_City",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
/** Fecha ISO → «jue 10 de dic, 10:00» en hora del centro de México. */
export const formatWhen = (iso: string) => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : when.format(at);
};

/** Id determinista del borrador `i` de una tarea (reintentos no duplican). */
const draftId = (taskId: string, i: number) =>
  createHash("sha256")
    .update(JSON.stringify(["charge", taskId, i]))
    .digest("hex")
    .slice(0, 16);

/**
 * Borrador que crea un paso `chargeNew` al ejecutarse (`runPlanSteps` usa la
 * tarea `${taskId}:${n}` y una sola entrada).
 */
export const chargeNewDraftId = (taskId: string, n: number) =>
  draftId(`${taskId}:${n}`, 0);

type DraftEntry = OperationOf<"drafts">["entries"][number];
/** Cobro que no se pudo preparar y qué le falta, en palabras de la operadora. */
export type SkippedDraft = { query: string; reason: string };

const listed = (ps: Patient[]) =>
  ps
    .slice(0, 3)
    .map((p) => `*${p.alias}* (${formatPhone(p.phone)})`)
    .join(", ");

/** Por qué un nombre no lleva a un paciente cobrable, con sugerencias. */
async function whyNot(
  store: Pick<PaymentStore, "patients">,
  query: string,
  found: Patient[],
): Promise<string> {
  if (found.length > 1)
    return `hay ${found.length} clientes con ese nombre: ${listed(found)}. Dime cuál.`;
  if (found.length === 1)
    return "no tiene permiso para mensajes y cobros. Si te lo dio, dímelo y lo actualizo.";
  // Sin coincidencia: probar con el primer nombre para sugerir («Carla Elizabeth» → «Carla Liseth»).
  const first = query.trim().split(/\s+/)[0] ?? "";
  const similar =
    first.length >= 3 && first !== query.trim() && !/\d/.test(first)
      ? await store.patients(first)
      : [];
  return similar.length > 0 && similar.length <= 3
    ? `no lo encontré así. ¿Es ${listed(similar)}? Si es alguien nuevo, mándame su teléfono de 10 dígitos.`
    : "no está registrado. Mándame su teléfono de 10 dígitos y lo doy de alta.";
}

/**
 * Resuelve cada cobro propuesto a un paciente único con consentimiento, sin
 * escribir nada. Lo usan `prepareDrafts` y `POST /v1/plans` (el api no escribe
 * cobros: el borrador lo crea el worker al ejecutar el paso aprobado).
 */
export async function resolveDrafts(d: {
  entries: OperationOf<"drafts">["entries"];
  store: Pick<PaymentStore, "patients">;
  partial?: boolean;
}): Promise<
  | {
      resolved: (DraftEntry & { patient: Patient; i: number })[];
      skipped: SkippedDraft[];
    }
  | { error: string }
> {
  const resolved: (DraftEntry & { patient: Patient; i: number })[] = [];
  const skipped: SkippedDraft[] = [];
  for (const [i, entry] of d.entries.entries()) {
    const patients = await d.store.patients(entry.query);
    const patient = patients.length === 1 ? patients[0] : undefined;
    if (patient?.consent) {
      resolved.push({ ...entry, patient, i });
      continue;
    }
    if (!d.partial)
      return patients.length !== 1
        ? {
            error: `No hay coincidencia única para ${entry.query}. Registra o usa el teléfono de 10 dígitos; no se crearon cobros.`,
          }
        : { error: "Falta consentimiento del cliente. No se crearon cobros." };
    skipped.push({
      query: entry.query,
      reason: await whyNot(d.store, entry.query, patients),
    });
  }
  return { resolved, skipped };
}

/**
 * Crea borradores de cobro (status `draft`, vencen en 10 minutos). Resuelve cada
 * paciente a un registro único con consentimiento. Por defecto, si uno falla no
 * crea ninguno (`Cobrar`); con `partial` crea los que sí se pueden y devuelve
 * en `skipped` qué le falta a cada uno (planes del asistente, ADR 0014).
 */
export async function prepareDrafts(d: {
  entries: OperationOf<"drafts">["entries"];
  task: ChatTask;
  store: PaymentStore;
  allowed: () => Promise<boolean>;
  now: () => Date;
  partial?: boolean;
}): Promise<
  | {
      charges: Charge[];
      skipped: SkippedDraft[];
      /** Entrada que originó cada borrador (por id): anticipo en %, «ya pasó». */
      entryOf: Map<string, DraftEntry>;
    }
  | { error: string }
> {
  const found = await resolveDrafts(d);
  if ("error" in found) return found;
  const { resolved, skipped } = found;
  const charges: Charge[] = [];
  const entryOf = new Map<string, DraftEntry>();
  for (const { i, ...entry } of resolved) {
    if (!(await d.allowed()))
      return { error: "Sesión vencida; revisa Agenda antes de continuar." };
    const id = draftId(d.task.id, i);
    const charge: Charge = {
      id,
      operatorId: d.task.operatorId,
      patient: entry.patient,
      amountMinor: entry.amountMinor,
      concept: entry.concept,
      appointmentAt: entry.appointmentAt,
      createdAt: d.now().toISOString(),
      draftExpiresAt: new Date(d.now().getTime() + 600_000).toISOString(),
      status: "draft",
      attendance: "scheduled",
      ...(entry.depositMinor
        ? { depositMinor: entry.depositMinor, totalMinor: entry.amountMinor }
        : {}),
    };
    await d.store.draft(charge);
    charges.push(charge);
    const { patient: _, ...source } = entry;
    entryOf.set(id, source);
  }
  return { charges, skipped, entryOf };
}

export async function draftCharges(
  op: OperationOf<"drafts">,
  d: OperationContext,
): Promise<string> {
  const prepared = await prepareDrafts({
    entries: op.entries,
    task: d.task,
    store: d.store,
    allowed: d.allowed,
    now: d.now,
  });
  if ("error" in prepared) return prepared.error;
  const lines = prepared.charges.map((c) => `${c.id}: ${describeDraft(c)}`);
  return `${d.simulated ? "SIMULACIÓN. " : ""}Propuestas (no enviadas):\n${lines.join("\n")}\nConfirma destinatario, importe y cita y, si todo es correcto, envía antes de 10 minutos:\nAprobar ${prepared.charges.map((c) => c.id).join(", ")}\nCambios requieren nueva propuesta.`;
}
