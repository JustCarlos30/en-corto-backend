// Propuestas de cobro: se guardan como borrador y nunca se envían aquí.
import { createHash } from "node:crypto";
import { type Charge, formatPesos } from "@yacayo/domain";
import type { OperationContext } from "../context.js";
import type { OperationOf } from "../operation.js";

export async function draftCharges(
  op: OperationOf<"drafts">,
  d: OperationContext,
): Promise<string> {
  const { store } = d;
  const resolved = [];
  for (const entry of op.entries) {
    const patients = await store.patients(entry.query);
    if (patients.length !== 1)
      return `No hay coincidencia única para ${entry.query}. Registra o usa el teléfono de 10 dígitos; no se crearon cobros.`;
    const patient = patients[0];
    if (!patient?.consent)
      return "Falta consentimiento del paciente. No se crearon cobros.";
    resolved.push({ ...entry, patient });
  }
  const lines = [];
  const lineIds: string[] = [];
  for (const [i, entry] of resolved.entries()) {
    if (!(await d.allowed()))
      return "Sesión vencida; revisa Agenda antes de continuar.";
    const id = createHash("sha256")
      .update(JSON.stringify(["charge", d.task.id, i]))
      .digest("hex")
      .slice(0, 16);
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
    };
    await store.draft(charge);
    lineIds.push(id);
    lines.push(
      `${id}: ${entry.patient.alias}, teléfono ${entry.patient.phone}, $${formatPesos(entry.amountMinor)} MXN, ${entry.appointmentAt}, ${entry.concept}.`,
    );
  }
  return `${d.simulated ? "SIMULACIÓN. " : ""}Propuestas (no enviadas):\n${lines.join("\n")}\nConfirma destinatario, importe y cita y, si todo es correcto, envía antes de 10 minutos:\nAprobar ${lineIds.join(", ")}\nCambios requieren nueva propuesta.`;
}
