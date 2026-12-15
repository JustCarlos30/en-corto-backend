// Agenda del día, recordatorios y asistencia a citas.
import { formatPesos } from "@encorto/domain";
import type { OperationContext } from "../context.js";
import type { OperationOf } from "../operation.js";

/** Estados en palabras de la operadora (agenda e historial; Estado conserva los técnicos). */
const STATUS: Record<string, string> = {
  draft: "borrador",
  offered: "ofrecido",
  sending: "enviando",
  pending: "pendiente de pago",
  verified: "pagado y verificado",
  expired: "vencido",
  rejected: "rechazado",
  unknown: "por revisar",
  cancelled: "cancelado",
  scheduled: "cita programada",
  attended: "asistió",
  missed: "no asistió",
};
export const statusLabel = (s: string) => STATUS[s] ?? s;

export async function agenda(
  op: OperationOf<"agenda">,
  d: OperationContext,
): Promise<string> {
  const charges = await d.store.list({ day: op.day });
  return `${charges.filter((c) => c.status === "verified").length} de ${charges.filter((c) => c.status !== "cancelled").length} pagos verificados entre las últimas 100 citas; mostrando hasta 25 (${d.simulated ? "SIMULACIÓN" : "MXN"}).\n${
    charges
      .slice(0, 25)
      .map(
        (c) =>
          `${c.id} ${c.patient.alias} $${formatPesos(c.amountMinor)}: ${statusLabel(c.status)}, ${statusLabel(c.attendance)}`,
      )
      .join("\n") || "Sin citas."
  }`;
}

export async function scheduleReminder(
  op: OperationOf<"remind">,
  d: OperationContext,
): Promise<string> {
  if (Date.parse(op.at) <= d.now().getTime())
    return "El recordatorio necesita una fecha futura con zona horaria.";
  if (d.reminderDelivery === "none")
    return "⚠️ No programé el recordatorio: la plantilla de recordatorio aún no está aprobada y los mensajes a pacientes no están activados en este consultorio.";
  if (!(await d.store.scheduleReminder(op.id, new Date(op.at).toISOString())))
    return "No se programó: cobro no pendiente o recordatorio ya existente.";
  return d.reminderDelivery === "window"
    ? "Recordatorio programado. Solo se enviará si el cobro sigue pendiente y hay consentimiento. La plantilla de recordatorio aún no está aprobada: saldrá como mensaje normal solo si el paciente te escribió en las 24 horas antes del envío; si no, te aviso en la app."
    : "Recordatorio programado. Solo se enviará si el cobro sigue pendiente y hay consentimiento.";
}

export async function recordAttendance(
  op: OperationOf<"attendance">,
  { store }: OperationContext,
): Promise<string> {
  return (await store.attendance(op.id, op.value))
    ? "Asistencia actualizada; el estado del pago no cambia."
    : "Cita no encontrada.";
}
