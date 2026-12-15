// Citas que ya pasaron (D27): un cobro de una cita cuya hora ya pasó no se
// prepara ni se ejecuta en silencio. Solo con su confirmación explícita
// («cóbrala aunque ya pasó» → `| ya pasó` en el `Cobrar`) o con otra hora.

/** Margen: una cita que empezó hace 15 minutos o menos sigue contando como de ahora. */
export const PAST_TOLERANCE_MS = 15 * 60_000;

/** ¿La cita empezó hace más de `PAST_TOLERANCE_MS`? Una fecha inválida no cuenta. */
export function appointmentPast(iso: string, now: Date): boolean {
  const at = Date.parse(iso);
  return Number.isFinite(at) && at < now.getTime() - PAST_TOLERANCE_MS;
}

const TZ = "America/Mexico_City";
const dayKey = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const hour = new Intl.DateTimeFormat("es-MX", {
  timeZone: TZ,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const longDay = new Intl.DateTimeFormat("es-MX", {
  timeZone: TZ,
  weekday: "short",
  day: "numeric",
  month: "short",
});

/** «de hoy a las 14:00», «de ayer a las 9:30» o «del lun 14 de dic a las 14:00». */
export function appointmentWhen(iso: string, now: Date): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const day = dayKey.format(at);
  const today = dayKey.format(now);
  const yesterday = dayKey.format(new Date(now.getTime() - 86_400_000));
  const prefix =
    day === today
      ? "de hoy"
      : day === yesterday
        ? "de ayer"
        : `del ${longDay.format(at)}`;
  return `${prefix} a las ${hour.format(at)}`;
}

/** La pregunta que ve ella: «su cita de hoy a las 14:00 ya pasó. ¿La cobro…?». */
export const pastQuestion = (iso: string, now: Date) =>
  `su cita ${appointmentWhen(iso, now)} ya pasó. ¿La cobro de todos modos o es para otra hora?`;

/** Texto completo con el nombre, para el resultado de un paso que no se ejecutó. */
export const pastAppointmentText = (who: string, iso: string, now: Date) =>
  `⚠️ La cita de *${who}* ${appointmentWhen(iso, now)} ya pasó. ¿La cobro de todos modos o es para otra hora? No le mandé nada.`;
