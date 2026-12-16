// Cobros y agenda para la app y el dashboard (API v1). El api solo lee cobros;
// cancelar un cobro sin pagar (igual que el comando Cancelar) se encola y
// lo ejecuta el worker (`runChargeRequests`).
import type { Charge, PaymentStatus } from "@encorto/domain";
import type {
  ChargeRequest,
  ChargeRequestQueue,
  ChargeRequestResult,
  ChargeRequestWorker,
} from "../ports/charge-requests.js";
import type { EventOutbox } from "../ports/event-outbox.js";
import type {
  ChargeListOptions,
  PaymentStore,
} from "../ports/payment-store.js";

export const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  "draft",
  "offered",
  "sending",
  "pending",
  "verified",
  "expired",
  "rejected",
  "unknown",
  "cancelled",
];

export const isPaymentStatus = (value: string): value is PaymentStatus =>
  (PAYMENT_STATUSES as readonly string[]).includes(value);

/**
 * Ids opacos de pacientes por teléfono (`PatientDirectory.idsByPhone`): el
 * `publicId` aleatorio del paciente (D9), el mismo de GET /v1/patients. Un
 * teléfono sin paciente en el directorio no aparece en el mapa.
 */
export type PatientIds = (
  phones: readonly string[],
) => Promise<ReadonlyMap<string, string>>;

export type AppCharge = {
  id: string;
  patient: { id: string | null; alias: string; phoneLast4: string };
  amountMinor: number;
  totalMinor?: number;
  depositMinor?: number;
  concept: string;
  appointmentAt: string;
  status: PaymentStatus;
  attendance: Charge["attendance"];
  payMethod?: "push" | "qr";
  /** Sin CLABE activa: al paciente solo se le pidió confirmar asistencia. */
  attendanceOnly?: true;
  createdAt: string;
  approvedAt?: string;
  expiresAt?: string;
  verifiedAt?: string;
};

/**
 * Cobro en el formato del contrato (`Charge`): el único mapeador de cobros de
 * la API v1 (cobros, agenda, detalle de paciente). Nunca el teléfono completo,
 * el celular de CoDi, ids de pey ni evidencia; `verifiedAt` solo con pago
 * confirmado por pey (status `verified`). `patientId`: `publicId` del
 * paciente, o null si ya no está en el directorio.
 */
export function toAppCharge(c: Charge, patientId: string | null) {
  const charge: AppCharge = {
    id: c.id,
    patient: {
      id: patientId,
      alias: c.patient.alias,
      phoneLast4: c.patient.phone.slice(-4),
    },
    amountMinor: c.amountMinor,
    ...(c.totalMinor !== undefined ? { totalMinor: c.totalMinor } : {}),
    ...(c.depositMinor !== undefined ? { depositMinor: c.depositMinor } : {}),
    concept: c.concept,
    appointmentAt: c.appointmentAt,
    status: c.status,
    attendance: c.attendance,
    ...(c.payMethod ? { payMethod: c.payMethod } : {}),
    ...(c.flow?.attendanceOnly ? { attendanceOnly: true as const } : {}),
    createdAt: c.createdAt,
    ...(c.approvedAt ? { approvedAt: c.approvedAt } : {}),
    ...(c.expiresAt ? { expiresAt: c.expiresAt } : {}),
    ...(c.status === "verified" && c.verifiedAt
      ? { verifiedAt: c.verifiedAt }
      : {}),
  };
  return charge;
}

/** Varios cobros con el id opaco de cada paciente (una sola consulta). */
export async function toAppCharges(
  charges: readonly Charge[],
  patientIds: PatientIds,
): Promise<AppCharge[]> {
  const ids = charges.length
    ? await patientIds([...new Set(charges.map((c) => c.patient.phone))])
    : new Map<string, string>();
  return charges.map((c) => toAppCharge(c, ids.get(c.patient.phone) ?? null));
}

/** AAAA-MM-DD válido (fecha de calendario real). */
export function validDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const at = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day);
}

export const encodeChargeCursor = (c: Charge) =>
  Buffer.from(JSON.stringify([c.appointmentAt, c.id])).toString("base64url");

export function decodeChargeCursor(
  cursor: string,
): ChargeListOptions["after"] | null {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      value[0].length <= 64 &&
      typeof value[1] === "string" &&
      value[1].length > 0 &&
      value[1].length <= 128
    )
      return { appointmentAt: value[0], id: value[1] };
  } catch {}
  return null;
}

/** Página de cobros, cita más reciente primero. */
export async function listAppCharges(d: {
  store: Pick<PaymentStore, "list">;
  patientIds: PatientIds;
  from?: string;
  to?: string;
  status?: PaymentStatus;
  after?: ChargeListOptions["after"];
  limit: number;
}): Promise<{ items: AppCharge[]; nextCursor: string | null }> {
  const rows = await d.store.list({
    ...(d.from ? { from: d.from } : {}),
    ...(d.to ? { to: d.to } : {}),
    ...(d.status ? { status: d.status } : {}),
    ...(d.after ? { after: d.after } : {}),
    limit: d.limit + 1,
  });
  const page = rows.slice(0, d.limit);
  const last = page.at(-1);
  return {
    items: await toAppCharges(page, d.patientIds),
    nextCursor: rows.length > d.limit && last ? encodeChargeCursor(last) : null,
  };
}

/** Citas y cobros de un día, en orden de hora (igual que la agenda del panel). */
export async function appAgenda(d: {
  store: Pick<PaymentStore, "list">;
  patientIds: PatientIds;
  day: string;
}): Promise<AppCharge[] | null> {
  if (!validDay(d.day)) return null;
  const charges = await d.store.list({ day: d.day });
  return toAppCharges(
    charges.sort((a, b) => a.appointmentAt.localeCompare(b.appointmentAt)),
    d.patientIds,
  );
}

export type CancelResult =
  | { kind: "cancelled"; charge: Charge }
  /** El worker todavía no lo ejecuta: la app ve el estado actual (202). */
  | { kind: "queued"; charge: Charge }
  | { kind: "not_found" }
  | { kind: "conflict"; message: string };

/**
 * Estados que se pueden cancelar (D24): todo lo que aún no se paga y no se
 * está enviando a pey en este instante. `verified` nunca; `sending` espera a
 * que pey conteste. Si ya había un cobro CoDi en pey (`pending`, `unknown`,
 * `expired`), cancelarlo no lo retira del banco del cliente: si lo paga, el
 * pago cuenta igual (`paymentMatches`) y nunca se le cobra otra vez.
 */
export const CANCELLABLE_STATUSES = [
  "draft",
  "offered",
  "pending",
  "unknown",
  "rejected",
  "expired",
] as const satisfies readonly PaymentStatus[];

const ALREADY_CANCELLED = "Ese cobro ya estaba cancelado.";
const ALREADY_PAID = "Ese cobro ya se pagó; no se puede cancelar.";
const SENDING =
  "Ese cobro se está enviando al banco en este momento; intenta de nuevo en un minuto.";
const NOT_YOURS = "Solo quien preparó el cobro puede cancelarlo.";

/** Por qué un cobro no se puede cancelar; null si sí se puede. */
export function cancelBlocked(
  charge: Pick<Charge, "status" | "operatorId">,
  operatorId: string,
): string | null {
  if (charge.status === "cancelled") return ALREADY_CANCELLED;
  if (charge.status === "verified") return ALREADY_PAID;
  if (charge.status === "sending") return SENDING;
  if (!(CANCELLABLE_STATUSES as readonly string[]).includes(charge.status))
    return ALREADY_PAID;
  if (charge.operatorId !== operatorId) return NOT_YOURS;
  return null;
}

/**
 * Texto para la profesional al cancelar: si ya había un cobro CoDi en pey,
 * se dice que no se retira de su banco (sin fingir que desapareció).
 */
export function cancelledText(charge: Pick<Charge, "status" | "patient">) {
  const who = `*${charge.patient.alias}*`;
  return ["pending", "unknown", "expired"].includes(charge.status)
    ? `Cancelé el cobro de ${who}. Si ya le había llegado la solicitud CoDi a su banco, no la puedo retirar de ahí: si la paga, el pago se registra y te aviso; no se le cobra otra vez.`
    : `Cancelé el cobro de ${who}. Ya no le llegará la invitación y su conversación queda cerrada.`;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `POST /v1/charges/{id}/cancel`: misma semántica que el comando `Cancelar`
 * (`CANCELLABLE_STATUSES`, solo quien lo preparó), pero el api no escribe cobros:
 * encola el pedido, el worker lo ejecuta (`runChargeRequests`) y aquí se
 * espera hasta `waitMs` a que termine. Si tarda más, `queued` con el estado
 * actual (202) y el cambio llega después como `charge.updated`.
 */
export async function cancelAppCharge(d: {
  store: Pick<PaymentStore, "get">;
  requests: ChargeRequestQueue;
  operatorId: string;
  id: string;
  now: Date;
  waitMs?: number;
  pollMs?: number;
}): Promise<CancelResult> {
  const charge = await d.store.get(d.id);
  if (!charge) return { kind: "not_found" };
  const blocked = cancelBlocked(charge, d.operatorId);
  if (blocked) return { kind: "conflict", message: blocked };
  const request = await d.requests.enqueueCancel({
    chargeId: d.id,
    operatorId: d.operatorId,
    now: d.now,
  });
  const wait = d.waitMs ?? 4000;
  const poll = Math.max(10, d.pollMs ?? 200);
  const started = Date.now();
  let current: ChargeRequest | null = request;
  while (current?.status !== "done" && Date.now() - started < wait) {
    await sleep(poll);
    current = await d.requests.get(request.id);
  }
  const after = (await d.store.get(d.id)) ?? charge;
  if (current?.status !== "done") return { kind: "queued", charge: after };
  if (current.result === "cancelled")
    return { kind: "cancelled", charge: after };
  if (current.result === "not_found") return { kind: "not_found" };
  return {
    kind: "conflict",
    message:
      cancelBlocked(after, d.operatorId) ?? "El cobro cambió; vuelve a cargar.",
  };
}

/**
 * Worker: ejecuta los pedidos de la app sobre cobros de este consultorio
 * (hoy, cancelar un cobro sin pagar con `PaymentStore.cancel`, igual que `Cancelar`)
 * y publica `charge.updated`. Devuelve cuántos atendió.
 */
export async function runChargeRequests(d: {
  requests: ChargeRequestWorker;
  store: Pick<PaymentStore, "get" | "cancel">;
  events?: EventOutbox;
  businessId: string;
  now: () => Date;
  limit?: number;
}): Promise<number> {
  let done = 0;
  for (let i = 0; i < (d.limit ?? 10); i++) {
    const request = await d.requests.claim(d.now());
    if (!request) break;
    const charge = await d.store.get(request.chargeId);
    let result: ChargeRequestResult;
    if (!charge) result = "not_found";
    else if (cancelBlocked(charge, request.operatorId)) result = "conflict";
    else
      result = (await d.store.cancel(request.chargeId, request.operatorId))
        ? "cancelled"
        : "conflict";
    if (result === "cancelled")
      await d.events
        ?.publish(
          {
            // Los cobros son del consultorio: lo ven todas sus operadoras.
            businessId: d.businessId,
            type: "charge.updated",
            data: { chargeId: request.chargeId, status: "cancelled" },
          },
          d.now(),
        )
        .catch(() => undefined);
    await d.requests.finish(request.id, result, d.now());
    done++;
  }
  return done;
}
