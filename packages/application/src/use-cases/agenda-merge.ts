// Una sola agenda del día: los cobros con cita (lo que ve `agenda`) más los
// eventos del calendario conectado cuyo título nombra a un cliente registrado
// («Cita Sofía») y que todavía no tienen cobro. Así «¿cuántos tengo hoy?»,
// «cóbrales» y «recuérdale a quien no ha pagado» hablan de las mismas citas.
// Solo lectura: el asistente propone el `Cobrar` de cada una y ella aprueba.
import type { Charge, Patient } from "@encorto/domain";
import { formatWhen } from "../operations/handlers/drafts.js";
import { appointmentPast } from "./past-appointment.js";

/** Evento tal como lo entrega la herramienta `calendario` (JSON). */
export type CalendarEntry = { inicio: string; titulo: string };

export type CalendarDay = {
  /** Eventos con un cliente único, sin cobro ese día y que aún no pasan. */
  appointments: { at: string; title: string; patient: Patient }[];
  /** Igual, pero la cita ya pasó (D27): se listan, no se cobran. */
  past: { at: string; title: string; patient: Patient }[];
  /** El título nombra a varios clientes posibles. */
  ambiguous: { at: string; title: string; options: Patient[] }[];
  /** Eventos que no nombran a un cliente (juntas, pendientes…). */
  other: { at: string; title: string }[];
  /** Eventos de clientes que ya tienen cobro ese día (ya están en la agenda). */
  charged: number;
};

const words = (v: string) =>
  v
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9ñ]+/)
    .filter(Boolean);

/** Lee la salida JSON de la herramienta `calendario`; null si no es una lista. */
export function parseCalendarEvents(raw: string): CalendarEntry[] | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(body)) return null;
  return body.flatMap((e) =>
    e &&
    typeof e === "object" &&
    typeof (e as Record<string, unknown>).inicio === "string" &&
    typeof (e as Record<string, unknown>).titulo === "string"
      ? [
          {
            inicio: (e as { inicio: string }).inicio,
            titulo: (e as { titulo: string }).titulo,
          },
        ]
      : [],
  );
}

/** Clientes que nombra un título: primero nombre completo, luego nombre de pila. */
export function patientsInTitle(
  title: string,
  patients: readonly Patient[],
): Patient[] {
  const t = new Set(words(title));
  const full = patients.filter((p) => {
    const w = words(p.alias);
    return w.length > 1 && w.every((x) => t.has(x));
  });
  if (full.length > 0) return full;
  return patients.filter((p) => {
    const first = words(p.alias)[0] ?? "";
    return first.length >= 3 && t.has(first);
  });
}

/**
 * Cruza los eventos del día con los clientes y los cobros. Un evento de día
 * completo (sin hora) no es una cita: va a `other`.
 */
export function calendarDay(
  events: readonly CalendarEntry[],
  charges: readonly Charge[],
  patients: readonly Patient[],
  /** Hora actual: las citas que ya pasaron van a `past`. */
  now?: Date,
): CalendarDay {
  const result: CalendarDay = {
    appointments: [],
    past: [],
    ambiguous: [],
    other: [],
    charged: 0,
  };
  const withCharge = new Set(
    charges.filter((c) => c.status !== "cancelled").map((c) => c.patient.phone),
  );
  const seen = new Set<string>();
  for (const e of events) {
    const timed = e.inicio.includes("T");
    const found = timed ? patientsInTitle(e.titulo, patients) : [];
    if (found.length === 0) {
      result.other.push({ at: e.inicio, title: e.titulo });
      continue;
    }
    if (found.length > 1) {
      result.ambiguous.push({ at: e.inicio, title: e.titulo, options: found });
      continue;
    }
    const patient = found[0] as Patient;
    if (withCharge.has(patient.phone)) {
      result.charged++;
      continue;
    }
    // Dos eventos del mismo cliente el mismo día: cuenta el primero.
    if (seen.has(patient.phone)) continue;
    seen.add(patient.phone);
    if (now && appointmentPast(e.inicio, now))
      result.past.push({ at: e.inicio, title: e.titulo, patient });
    else result.appointments.push({ at: e.inicio, title: e.titulo, patient });
  }
  return result;
}

/** Texto para el modelo: totales y, por cita sin cobro, cliente, teléfono y hora ISO. */
export function describeCalendarDay(
  day: CalendarDay,
  chargesCount: number,
): string {
  const onlyCalendar = day.appointments.length + day.past.length;
  const lines = [
    `Total de citas del día: ${chargesCount + onlyCalendar} (${chargesCount} con cobro, ${onlyCalendar} solo en el calendario).`,
  ];
  if (day.appointments.length > 0)
    lines.push(
      "Citas del calendario sin cobro (para cobrar o recordar: un Cobrar a ese teléfono con esa hora):",
      ...day.appointments.map(
        (a) =>
          `• ${a.patient.alias} · teléfono ${a.patient.phone} · ${formatWhen(a.at)} · inicio ${a.at} · evento «${a.title}»${a.patient.consent ? "" : " · sin permiso para mensajes y cobros"}`,
      ),
    );
  if (day.past.length > 0)
    lines.push(
      "Citas del calendario sin cobro que ya pasaron (no propongas Cobrar; si ella pide cobrarlas, pregunta si las cobra de todos modos o es para otra hora):",
      ...day.past.map(
        (a) =>
          `• ${a.patient.alias} · ${formatWhen(a.at)} · ya pasó · evento «${a.title}»`,
      ),
    );
  if (day.ambiguous.length > 0)
    lines.push(
      "Eventos con nombre ambiguo (pregunta cuál):",
      ...day.ambiguous.map(
        (a) =>
          `• ${formatWhen(a.at)} «${a.title}»: ${a.options
            .slice(0, 3)
            .map((p) => `${p.alias} (${p.phone})`)
            .join(", ")}`,
      ),
    );
  if (day.other.length > 0)
    lines.push(
      `Otros eventos del calendario (no son citas de clientes registrados): ${day.other
        .slice(0, 10)
        .map(
          (o) => `${o.at.includes("T") ? formatWhen(o.at) : o.at} «${o.title}»`,
        )
        .join("; ")}`,
    );
  return lines.join("\n");
}
