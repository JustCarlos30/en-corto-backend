import {
  type ChatTask,
  isCepDocument,
  type OperatorChatStore,
} from "../ports/operator-chat-store.js";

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
  /**
   * Adjunta el XML del CEP a un cobro ya verificado. Exige, como antes, una
   * sesión web vigente de esa operadora (Entrar con Google en el dashboard).
   */
  evidence?: (
    task: ChatTask,
    allowed: () => Promise<boolean>,
  ) => Promise<string>;
}

/** Sin sesión vigente: el CEP no se procesa (no hay «Entrar» por WhatsApp). */
export const CEP_NEEDS_SESSION =
  "Para adjuntar un CEP, entra antes al dashboard con Google y vuelve a mandar el XML con el pie CEP y el ID del cobro.";

/**
 * Cola de mensajes de operadoras y números sin cita al WhatsApp del
 * consultorio (`operator_chat_commands`). El WhatsApp es solo para pacientes:
 * nada de lo que llega aquí se interpreta (ni asistente, ni comandos, ni LLM);
 * se contesta una sola vez por ventana dónde está la app. La excepción es el
 * XML del CEP de una operadora con sesión web vigente.
 */
export async function processNextOperatorCommand(
  d: ChatDependencies,
): Promise<boolean> {
  const task = await d.chat.claim(d.now());
  if (!task) return false;
  try {
    if (
      d.evidence &&
      d.hasOperator(task.operatorId) &&
      isCepDocument(task.operation)
    ) {
      const allowed = async () =>
        d.hasOperator(task.operatorId) &&
        !!task.grantId &&
        (await d.chat.authorized(task, d.now()));
      const text = (await allowed())
        ? await d.evidence(task, allowed)
        : CEP_NEEDS_SESSION;
      await d.reply(task.operatorId, task.id, text);
      await d.chat.finish(task.id, "done", d.now());
      return true;
    }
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
