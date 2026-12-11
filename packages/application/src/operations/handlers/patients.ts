// Alta de pacientes y su historial.
import type { OperationContext } from "../context.js";
import type { OperationOf } from "../operation.js";
import { statusLabel } from "./schedule.js";

export async function savePatient(
  op: OperationOf<"patient">,
  d: OperationContext,
): Promise<string> {
  await d.store.savePatient(
    {
      phone: op.phone,
      alias: op.alias,
      consent: op.consent,
      reminders: op.consent,
    },
    d.task.operatorId,
    d.now(),
  );
  return `✅ *${op.alias}* guardado (···${op.phone.slice(-4)})${op.consent ? ", con permiso para mensajes y cobros." : ". Sin permiso: no le llegarán cobros ni recordatorios."}`;
}

export async function patientHistory(
  op: OperationOf<"history">,
  { store }: OperationContext,
): Promise<string> {
  const patients = await store.patients(op.query);
  if (patients.length !== 1 || !patients[0])
    return "Paciente ambiguo o inexistente; usa teléfono.";
  const history = await store.list({ phone: patients[0].phone });
  return `${patients[0].alias}: ${history.filter((c) => c.status === "verified").length} pagos verificados, ${history.filter((c) => c.attendance === "missed").length} inasistencias registradas.\n${history
    .slice(0, 10)
    .map((c) => `${c.id} ${statusLabel(c.status)} ${c.appointmentAt}`)
    .join("\n")}`;
}
