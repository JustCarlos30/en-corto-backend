// «Van X de N» del día (D34): cobros con cita hoy en la hora del centro de
// México, contados igual en Mongo y en los fakes.
import type { Charge, PaymentStatus } from "./charge.js";

const TZ = "America/Mexico_City";
const dayKey = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** AAAA-MM-DD del instante en la hora del centro de México. */
export const mexicoDay = (at: Date) => dayKey.format(at);

/** Cuántos cobros del día ya confirmó el banco y cuántos hay en total. */
export type DayTally = { confirmed: number; total: number };

/**
 * Estados que no cuentan en la agenda del día: cancelado, vencido y borrador
 * (una propuesta que nunca se aprobó ni le llegó al cliente).
 */
export const DAY_TALLY_EXCLUDED: readonly PaymentStatus[] = [
  "cancelled",
  "expired",
  "draft",
];

/**
 * Cuenta los cobros cuya cita cae HOY (`now`) en la hora del centro de México.
 * `appointmentAt` guarda la zona que escribió la operadora: se compara como
 * instante. Una fecha inválida no cuenta.
 */
export function dayTallyCounts(
  charges: readonly Pick<Charge, "status" | "appointmentAt">[],
  now: Date,
): DayTally {
  const today = mexicoDay(now);
  let confirmed = 0;
  let total = 0;
  for (const c of charges) {
    if (DAY_TALLY_EXCLUDED.includes(c.status)) continue;
    const at = new Date(c.appointmentAt);
    if (Number.isNaN(at.getTime()) || mexicoDay(at) !== today) continue;
    total++;
    if (c.status === "verified") confirmed++;
  }
  return { confirmed, total };
}
