import type { OperationContext } from "./context.js";
import {
  approveCharges,
  cancelCharges,
  chargeStatus,
  recheckCharges,
} from "./handlers/charges.js";
import { draftCharges } from "./handlers/drafts.js";
import { patientHistory, savePatient } from "./handlers/patients.js";
import {
  agenda,
  recordAttendance,
  scheduleReminder,
} from "./handlers/schedule.js";
import { operationsHelp } from "./help.js";

/** Ejecuta una operación ya parseada si la sesión sigue vigente. */
export async function executeOperation(d: OperationContext): Promise<string> {
  const { operation: op } = d;
  if (!(await d.allowed())) return "Sesión vencida. Escribe Entrar.";
  switch (op.kind) {
    case "help":
      return operationsHelp;
    case "patient":
      return savePatient(op, d);
    case "drafts":
      return draftCharges(op, d);
    case "approve":
      return approveCharges(op, d);
    case "cancel":
      return cancelCharges(op, d);
    case "recheck":
      return recheckCharges(op, d);
    case "status":
      return chargeStatus(op, d);
    case "agenda":
      return agenda(op, d);
    case "history":
      return patientHistory(op, d);
    case "remind":
      return scheduleReminder(op, d);
    case "attendance":
      return recordAttendance(op, d);
    case "move":
    case "message":
      // Solo existen como pasos de un plan: nunca se ejecutan sin aprobación.
      return "Mover una cita o escribirle a un paciente se propone como plan y se ejecuta al aprobarlo: hazlo desde la app.";
    case "approvePlan":
    case "discardPlan":
    case "remember":
    case "forget":
    case "memory":
      return d.assistant
        ? d.assistant(op)
        : "El asistente no está configurado en este despliegue.";
    case "connect":
    case "disconnect":
    case "connections":
    case "event":
      return d.connections
        ? d.connections(op)
        : "Las conexiones no están configuradas en este despliegue.";
    case "googleLink":
    case "googleUnlink":
    case "googleAnswer":
      // El worker las atiende antes, si el login con Google está configurado.
      return "Entrar con Google no está activado en este despliegue.";
    case "proposal":
    case "media":
      return d.interpret
        ? d.interpret(op, d.task)
        : "Interpretación no configurada. Usa los comandos de Ayuda.";
  }
}
