// Panel web de la operadora: pacientes y agenda. Misma validación que WhatsApp.
import { type Charge, formatPesos, type Patient } from "@encorto/domain";
import type { PaymentStore } from "../ports/payment-store.js";

export const PANEL_IMPORT_LIMIT = 200;
export const PANEL_LIST_LIMIT = 1000;

export type PanelStore = Pick<
  PaymentStore,
  "allPatients" | "savePatient" | "list"
>;

/** Teléfono MX a 10 dígitos; acepta espacios, guiones y lada 52 o 521. */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  const local = digits.replace(/^52(1)?(?=\d{10}$)/, "");
  return /^\d{10}$/.test(local) ? local : null;
}

/**
 * Forma canónica del número de WhatsApp de una operadora: un celular de
 * México llega como `52…` o `521…` (y la app manda 10 dígitos); los tres dan
 * `52` + 10 dígitos, así un mismo teléfono tiene un solo operatorId. Otros
 * países quedan con sus dígitos tal cual. Se usa en cada frontera (código,
 * alta, operators.resolve, entrada de Kapso) con API_V1=on.
 */
export function canonicalWhatsAppPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  const local =
    /^(52|521)\d{10}$/.test(digits) || /^\d{10}$/.test(digits)
      ? normalizePhone(digits)
      : null;
  return local ? `52${local}` : digits;
}

export type PanelPatientInput = {
  alias: string;
  phone: string;
  consent: boolean;
};

/** Valida una fila del panel; devuelve el paciente o el motivo de rechazo. */
export function panelPatient(raw: unknown): Patient | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return "Fila inválida";
  const r = raw as Record<string, unknown>;
  const alias =
    typeof r.alias === "string" ? r.alias.trim().replace(/\s+/g, " ") : "";
  if (!alias || alias.length > 80) return "Nombre de 1 a 80 caracteres";
  if (/[<>{}|]/.test(alias)) return "El nombre tiene caracteres no permitidos";
  const phone = typeof r.phone === "string" ? normalizePhone(r.phone) : null;
  if (!phone) return "Teléfono de 10 dígitos";
  if (typeof r.consent !== "boolean") return "Indica el consentimiento";
  return { alias, phone, consent: r.consent, reminders: r.consent };
}

export async function listPanelPatients(store: PanelStore) {
  return (await store.allPatients(PANEL_LIST_LIMIT)).map((p) => ({
    alias: p.alias,
    phone: p.phone,
    consent: p.consent,
  }));
}

/**
 * Guarda un lote (alta, corrección o importación). Valida todo antes de
 * escribir: si una fila falla no se guarda ninguna, como en WhatsApp.
 */
export async function savePanelPatients(
  store: PanelStore,
  operatorId: string,
  rows: unknown,
  now: Date,
): Promise<{ saved: number } | { errors: { row: number; error: string }[] }> {
  if (
    !Array.isArray(rows) ||
    rows.length === 0 ||
    rows.length > PANEL_IMPORT_LIMIT
  )
    return {
      errors: [{ row: 0, error: `Entre 1 y ${PANEL_IMPORT_LIMIT} pacientes` }],
    };
  const patients: Patient[] = [];
  const errors: { row: number; error: string }[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of rows.entries()) {
    const p = panelPatient(raw);
    if (typeof p === "string") errors.push({ row: i + 1, error: p });
    else if (seen.has(p.phone))
      errors.push({ row: i + 1, error: "Teléfono repetido en la lista" });
    else {
      seen.add(p.phone);
      patients.push(p);
    }
  }
  if (errors.length > 0) return { errors };
  for (const p of patients) await store.savePatient(p, operatorId, now);
  return { saved: patients.length };
}

const STATUS: Record<Charge["status"], string> = {
  draft: "Borrador",
  offered: "Esperando al paciente",
  sending: "Enviando",
  pending: "Esperando pago",
  verified: "Pagado",
  expired: "Vencido",
  rejected: "Rechazado",
  unknown: "Por confirmar",
  cancelled: "Cancelado",
};
const ATTENDANCE: Record<Charge["attendance"], string> = {
  scheduled: "Agendada",
  attended: "Asistió",
  missed: "Faltó",
  cancelled: "Cancelada",
};

/** Cobros y citas de un día (AAAA-MM-DD), con estados en español. */
export async function panelAgenda(store: PanelStore, day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)))
    return null;
  const charges = await store.list({ day });
  return charges
    .sort((a, b) => a.appointmentAt.localeCompare(b.appointmentAt))
    .map((c) => ({
      id: c.id,
      alias: c.patient.alias,
      phoneEnd: c.patient.phone.slice(-4),
      amount: formatPesos(c.amountMinor),
      at: c.appointmentAt,
      concept: c.concept,
      status: c.status,
      statusLabel: STATUS[c.status],
      attendance: ATTENDANCE[c.attendance],
    }));
}
