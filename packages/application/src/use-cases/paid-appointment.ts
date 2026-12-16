// D36: pagar confirma la cita. Un cobro pagado de un cliente para una cita
// (mismo teléfono y mismo instante de `appointmentAt`) cuenta como asistencia
// confirmada: no se le pregunta «¿Confirmas tu asistencia?» ni se le avisa a
// la profesional que sigue sin confirmar, y los otros cobros sin pagar ni
// enviados de esa misma cita se cancelan con el mismo `store.cancel` de D24.
import type { Charge } from "@encorto/domain";
import type { PaymentStore } from "../ports/payment-store.js";
import { cancelBlocked } from "./app-charges.js";
import { retirableCharge } from "./replaced-plan.js";

/** Cobros del cliente que se revisan al buscar los de la misma cita. */
const CLIENT_CHARGES = 200;

/** ¿Mismo cliente y misma cita? `appointmentAt` se compara como instante. */
export function sameAppointment(
  a: Pick<Charge, "patient" | "appointmentAt">,
  b: Pick<Charge, "patient" | "appointmentAt">,
): boolean {
  const at = Date.parse(a.appointmentAt);
  return (
    a.patient.phone === b.patient.phone &&
    Number.isFinite(at) &&
    at === Date.parse(b.appointmentAt)
  );
}

/**
 * Pagado, o el cliente ya dijo «Sí, confirmo» / «Ahí estaré» (sin cancelar
 * la cita).
 */
export const attendanceConfirmed = (c: Charge) =>
  c.status !== "cancelled" &&
  c.attendance !== "cancelled" &&
  (c.status === "verified" || c.flow?.confirmed === "yes");

/**
 * Cuánto antes de la cita un pago cuenta como confirmación. El recordatorio
 * de asistencia (D25) sale 24 h antes; 36 h cubre también a quien pagó en las
 * 12 h previas a ese recordatorio.
 */
export const PAID_CONFIRMS_MS = 36 * 3_600_000;

/**
 * ¿El pago llegó dentro de las 36 h antes de la cita? Entonces pagar ya fue
 * su confirmación y el recordatorio de asistencia (D25) no sale: preguntaría
 * «¿Confirmas tu asistencia?» poco después de «✅ Pago recibido».
 */
export function paidInReminderWindow(c: Charge): boolean {
  if (c.status !== "verified" || !c.verifiedAt) return false;
  const left = Date.parse(c.appointmentAt) - Date.parse(c.verifiedAt);
  return Number.isFinite(left) && left <= PAID_CONFIRMS_MS;
}

/** Los otros cobros del mismo cliente para la misma cita. */
export async function sameAppointmentCharges(
  store: Pick<PaymentStore, "list">,
  c: Charge,
): Promise<Charge[]> {
  const rows = await store.list({
    phone: c.patient.phone,
    limit: CLIENT_CHARGES,
  });
  return rows.filter((x) => x.id !== c.id && sameAppointment(x, c));
}

/**
 * Tras el pago de `paid`: cancela los otros cobros de la misma cita que
 * siguen en `draft`/`offered` sin nada en pey (sin `transactionId` ni
 * `codiId`), como D32. Nunca toca un cobro pagado, enviándose o ya en CoDi.
 * Devuelve los ids cancelados; nunca lanza.
 */
export async function cancelPaidSiblings(
  store: Pick<PaymentStore, "list" | "cancel">,
  paid: Charge,
): Promise<string[]> {
  try {
    const done: string[] = [];
    for (const s of await sameAppointmentCharges(store, paid)) {
      if (!retirableCharge(s) || cancelBlocked(s, s.operatorId)) continue;
      if (await store.cancel(s.id, s.operatorId)) done.push(s.id);
    }
    return done;
  } catch {
    return [];
  }
}
