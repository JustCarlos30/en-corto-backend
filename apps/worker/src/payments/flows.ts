import {
  type ChatTask,
  executeAssistantOperation,
  executeOperation,
  recordConversation,
  runPaymentMaintenance,
} from "@yacayo/application";
import { createInterpreter } from "./interpret.js";
import type { PaymentPorts } from "./ports.js";

// Tareas de pagos del worker: operaciones del chat y mantenimiento periódico.
export function createPaymentFlows(ports: PaymentPorts) {
  const { store, gateway, now, simulated, assistant, connections } = ports;
  const interpret = createInterpreter(ports);
  const operation = async (
    task: ChatTask,
    allowed: () => Promise<boolean>,
  ): Promise<string> => {
    if (!task.operation) return "Solicitud inválida.";
    if (
      task.operation.kind === "remind" &&
      !simulated &&
      !ports.reminderTemplate
    )
      return "Configura primero una plantilla aprobada de recordatorio en Kapso.";
    const reply = await executeOperation({
      operation: task.operation,
      task,
      store,
      gateway,
      allowed,
      now,
      simulated,
      interpret: (input) => interpret(input, task, allowed),
      ...(assistant
        ? {
            assistant: (op) =>
              executeAssistantOperation({
                operation: op,
                task,
                store,
                assistant,
                gateway,
                allowed,
                now,
                simulated,
                ...(connections?.calendar
                  ? { calendar: connections.calendar }
                  : {}),
                converse: (text) =>
                  interpret({ kind: "proposal", text }, task, allowed),
              }),
          }
        : {}),
      ...(connections
        ? { connections: (op) => connections.handle(op, task, allowed) }
        : {}),
    });
    // Contexto para el siguiente mensaje de la misma sesión (no bloquea).
    if (assistant) await recordConversation(assistant, task, reply, now());
    return reply;
  };
  return {
    operation,
    maintain: () =>
      runPaymentMaintenance({
        store,
        gateway,
        now,
        hasOperator: ports.hasOperator,
        notify: ports.notify,
        simulated,
        remind: async (phone) => {
          if (simulated) return true;
          return ports.sendReminder(phone);
        },
      }),
  };
}
