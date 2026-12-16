// D37: la cita confirmada llega al calendario conectado de la profesional.
// Confirmada = pagada (anticipo o total, verificada por el banco) o con «Sí,
// confirmo» del cliente (también en modo solo asistencia). Un solo evento por
// cita: se reclama en el cobro antes de llamar a Google y se guarda el id que
// devuelve. Nunca frena el pago ni la confirmación: corre en el
// mantenimiento del worker y, si Google falla, se reintenta más tarde.
import {
  CALENDAR_EVENT_ATTEMPTS,
  CALENDAR_EVENT_RETRY_MS,
  type Charge,
} from "@encorto/domain";
import { formatWhen } from "../operations/handlers/drafts.js";
import type { CalendarEvent, CalendarPlacement } from "../ports/mcp.js";
import type { PaymentStore } from "../ports/payment-store.js";
import { attendanceConfirmed, sameAppointment } from "./paid-appointment.js";

/** Lo que el worker necesita del calendario conectado. */
export type ConfirmedCalendar = {
  /** ¿Hay calendario conectado? Sin esto no se reclama ni se llama. */
  connected(): Promise<boolean>;
  place(event: CalendarEvent): Promise<CalendarPlacement>;
};

export type ConfirmedCalendarDeps = {
  store: Pick<
    PaymentStore,
    "calendarDue" | "claimCalendarEvent" | "finishCalendarEvent" | "list"
  >;
  calendar: ConfirmedCalendar;
  now: () => Date;
  /** Una línea sin datos personales (sin nombre, teléfono ni id). */
  log?: (key: string, line: string) => void;
  /**
   * Aviso a la profesional cuando el evento quedó creado (el chat de la app).
   * Mejor esfuerzo: si falla, el evento ya quedó y no se repite.
   */
  announce?: (c: Charge, tag: "pagada" | "confirmada") => Promise<void>;
};

const HOUR = 60 * 60_000;
/** Citas de hace más de esto ya no se agendan (no llenar el calendario de pasado). */
export const CALENDAR_PAST_MS = 24 * HOUR;
/** Pagos o confirmaciones de hace más de esto no se revisan (acota la consulta). */
export const CALENDAR_RECENT_MS = 2 * 24 * HOUR;

/**
 * ¿Pagó o confirmó hace poco (`CALENDAR_RECENT_MS`)? Así la consulta no
 * recorre cobros viejos que nunca tendrán evento.
 */
export function calendarRecent(c: Charge, now: Date): boolean {
  const since = now.getTime() - CALENDAR_RECENT_MS;
  const at = c.status === "verified" ? c.verifiedAt : c.flow?.updatedAt;
  return at !== undefined && Date.parse(at) >= since;
}

/**
 * ¿Se puede reclamar el evento de `c` para `appointmentAt`? Misma regla que
 * `claimCalendarEvent` en Mongo (la usa el store en memoria).
 */
export function calendarClaimable(
  c: Charge,
  appointmentAt: string,
  now: Date,
  moved = false,
): boolean {
  if (c.appointmentAt !== appointmentAt || c.status === "cancelled")
    return false;
  if (!moved && !attendanceConfirmed(c)) return false;
  const e = c.calendar;
  if (!e) return true;
  if (moved && e.appointmentAt !== appointmentAt) return true;
  return (
    e.state === "failed" &&
    e.appointmentAt === appointmentAt &&
    e.attempts < CALENDAR_EVENT_ATTEMPTS &&
    Date.parse(e.at) <= now.getTime() - CALENDAR_EVENT_RETRY_MS
  );
}
const TITLE_MAX = 80;

/** «pagada» si el banco confirmó el pago; si no, «confirmada». */
export const calendarTag = (c: Charge): "pagada" | "confirmada" =>
  c.status === "verified" ? "pagada" : "confirmada";

/**
 * «✅ Juan · Consulta (pagada)». Sin teléfono: es el calendario de ella, y el
 * título lo verían sus invitados si los tuviera.
 */
export function calendarTitle(c: Charge, tag?: "pagada" | "confirmada") {
  const suffix = tag ? ` (${tag})` : "";
  const head = `${tag ? "✅ " : ""}${c.patient.alias} · ${c.concept}`;
  return `${head.slice(0, TITLE_MAX - suffix.length)}${suffix}`;
}

/**
 * Lo que La Agenda le dice a la profesional cuando la cita confirmada quedó
 * en su calendario: qué la confirmó (el pago o el «Sí, confirmo») y cuándo es.
 */
export const calendarConfirmedText = (
  c: Charge,
  tag: "pagada" | "confirmada",
) =>
  `📅 La Agenda: ${
    tag === "pagada"
      ? `el pago de ${c.patient.alias} confirmó`
      : `${c.patient.alias} confirmó`
  } su cita del ${formatWhen(c.appointmentAt)}. Ya está en tu calendario.`;

/** Evento de 1 h a la hora de la cita. */
export const calendarEvent = (
  c: Charge,
  at: string,
  tag?: "pagada" | "confirmada",
): CalendarEvent => ({
  title: calendarTitle(c, tag),
  start: at,
  end: new Date(Date.parse(at) + HOUR).toISOString(),
});

/** ¿Otro cobro de la misma cita ya tiene (o está creando) su evento? */
async function siblingHasEvent(
  store: Pick<PaymentStore, "list">,
  c: Charge,
): Promise<boolean> {
  const rows = await store.list({ phone: c.patient.phone, limit: 200 });
  return rows.some(
    (x) =>
      x.id !== c.id &&
      sameAppointment(x, c) &&
      x.calendar !== undefined &&
      (x.calendar.state === "created" || x.calendar.state === "claimed") &&
      Date.parse(x.calendar.appointmentAt) === Date.parse(c.appointmentAt),
  );
}

/**
 * Crea el evento de cada cita confirmada que aún no lo tiene. Devuelve
 * cuántos creó. Nunca lanza.
 */
export async function syncConfirmedEvents(
  d: ConfirmedCalendarDeps,
): Promise<number> {
  const { store } = d;
  if (
    !store.calendarDue ||
    !store.claimCalendarEvent ||
    !store.finishCalendarEvent
  )
    return 0;
  let created = 0;
  try {
    const due = (await store.calendarDue(d.now())).filter(attendanceConfirmed);
    if (due.length === 0) return 0;
    // Sin calendario conectado no se reclama nada: quedan para cuando lo conecte.
    if (!(await d.calendar.connected().catch(() => false))) return 0;
    for (const c of due) {
      const now = d.now();
      if (!(await store.claimCalendarEvent(c.id, c.appointmentAt, now)))
        continue;
      // D36: una cita es una; si otro cobro de ella ya tiene evento, no hay otro.
      if (await siblingHasEvent(store, c).catch(() => false)) {
        await store.finishCalendarEvent(c.id, { state: "skipped" }, now);
        continue;
      }
      const tag = calendarTag(c);
      const placed = await d.calendar
        .place(calendarEvent(c, c.appointmentAt, tag))
        .catch((): CalendarPlacement => ({ status: "unreachable" }));
      if (placed.status === "created") {
        await store.finishCalendarEvent(
          c.id,
          {
            state: "created",
            ...(placed.id ? { eventId: placed.id } : {}),
            tag,
          },
          d.now(),
        );
        created++;
        if (d.announce) await d.announce(c, tag).catch(() => undefined);
        continue;
      }
      // Sin datos personales: solo el motivo.
      d.log?.(
        `calendar-event ${placed.status}`,
        `Calendar event for a confirmed appointment not created: ${placed.status}`,
      );
      await store.finishCalendarEvent(c.id, { state: "failed" }, d.now());
      // El calendario se desconectó o rechazó el permiso: no insistir con los demás.
      if (placed.status === "disconnected" || placed.status === "unauthorized")
        break;
    }
  } catch {
    d.log?.(
      "calendar-event error",
      "Calendar sync for confirmed appointments failed",
    );
  }
  return created;
}

/**
 * La cita se movió (D17 o el cambio que pidió el cliente): crea el evento de
 * la hora nueva y guarda su id, así la confirmación no crea otro. El de la
 * hora anterior se queda: el servidor MCP no permite moverlo ni borrarlo.
 * Devuelve el texto para la operadora.
 */
export async function placeMovedEvent(
  d: Omit<ConfirmedCalendarDeps, "calendar"> & {
    calendar: Pick<ConfirmedCalendar, "place"> & {
      createEvent(event: CalendarEvent): Promise<string>;
    };
  },
  c: Charge,
  at: string,
): Promise<string> {
  const { store } = d;
  const tag = attendanceConfirmed(c) ? calendarTag(c) : undefined;
  const event = calendarEvent(c, at, tag);
  // Sin dónde guardar el id: como antes, solo crear.
  if (!store.claimCalendarEvent || !store.finishCalendarEvent)
    return d.calendar.createEvent(event);
  if (c.calendar?.state === "created" && c.calendar.appointmentAt === at)
    return "📅 Esa cita ya está en tu calendario.";
  const now = d.now();
  if (!(await store.claimCalendarEvent(c.id, at, now, { moved: true })))
    return "📅 Esa cita ya está en tu calendario o se está agendando.";
  const placed = await d.calendar
    .place(event)
    .catch((): CalendarPlacement => ({ status: "unreachable" }));
  if (placed.status === "created") {
    await store.finishCalendarEvent(
      c.id,
      {
        state: "created",
        ...(placed.id ? { eventId: placed.id } : {}),
        ...(tag ? { tag } : {}),
      },
      d.now(),
    );
    return `📅 Agendé *${event.title}* · ${formatWhen(at)} en tu calendario.`;
  }
  await store.finishCalendarEvent(c.id, { state: "failed" }, d.now());
  return placed.status === "disconnected"
    ? "📅 Tu calendario no está conectado o venció; no la agendé."
    : "📅 No pude agendarla en tu calendario.";
}
