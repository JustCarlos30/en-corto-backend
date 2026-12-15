import type { OperatorChatStore } from "../ports/operator-chat-store.js";

interface ChatDependencies {
  chat: OperatorChatStore;
  hasOperator: (id: string) => boolean;
  reply: (operatorId: string, commandId: string, text: string) => Promise<void>;
  now: () => Date;
  /** Reserva atómica por remitente (ver OperatorChatStore.reservePointer). */
  reserve: (operatorId: string, now: Date) => Promise<boolean>;
  /** Para una operadora registrada: dónde está la app. */
  operator: string;
  /** Para un número sin cuenta (puede ser un paciente sin cita abierta). */
  stranger: string;
}

/**
 * Cola de mensajes de operadoras y números sin cita al WhatsApp del
 * consultorio (`operator_chat_commands`). El WhatsApp es solo para pacientes
 * (D16): nada de lo que llega aquí se interpreta (ni asistente, ni comandos,
 * ni LLM, ni archivos); se contesta una sola vez por ventana dónde está la app.
 */
export async function processNextOperatorCommand(
  d: ChatDependencies,
): Promise<boolean> {
  const task = await d.chat.claim(d.now());
  if (!task) return false;
  try {
    if (await d.reserve(task.operatorId, d.now()))
      await d.reply(
        task.operatorId,
        task.id,
        d.hasOperator(task.operatorId) ? d.operator : d.stranger,
      );
    await d.chat.finish(task.id, "done", d.now());
    return true;
  } catch {
    // Puede que el mensaje ya haya salido: nunca se vuelve a reclamar.
    await d.chat.finish(task.id, "unknown", d.now());
    throw new Error("No se pudo completar el comando de WhatsApp");
  }
}
