// Agenda del día, recordatorios y asistencia a citas.
import { formatPesos } from "@yacayo/domain";
import type { OperationContext } from "../context.js";
import type { OperationOf } from "../operation.js";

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
          `${c.id} ${c.patient.alias} $${formatPesos(c.amountMinor)}: ${c.status}, ${c.attendance}`,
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
  return (await d.store.scheduleReminder(op.id, new Date(op.at).toISOString()))
    ? "Recordatorio programado. Solo se enviará si el cobro sigue pendiente y hay consentimiento."
    : "No se programó: cobro no pendiente o recordatorio ya existente.";
}

export async function recordAttendance(
  op: OperationOf<"attendance">,
  { store }: OperationContext,
): Promise<string> {
  return (await store.attendance(op.id, op.value))
    ? "Asistencia actualizada; el estado del pago no cambia."
    : "Cita no encontrada.";
}
