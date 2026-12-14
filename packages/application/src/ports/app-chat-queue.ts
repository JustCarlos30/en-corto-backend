// Mensajes de la operadora desde la app hacia el asistente (DECISIONS.md, D6).
// Viven en la misma cola que WhatsApp (`operator_chat_commands`) con canal
// `app`, pero el procesador de WhatsApp nunca los reclama: la respuesta no se
// manda por WhatsApp y la autorización es la sesión de la app, no un «Entrar».

export type AppChatTask = {
  /** `app:<historyId>`: un mensaje del historial se encola una sola vez. */
  id: string;
  /** Consultorio de la operadora al encolar (lo resolvió el registro). */
  businessId: string;
  operatorId: string;
  /** Sesión de la app; undefined con la cookie del panel. */
  sessionId?: string;
  /** Mensaje de la operadora en ChatHistoryStore. */
  historyId: string;
  text: string;
};

export interface AppChatQueue {
  enqueue(
    task: Omit<AppChatTask, "id">,
    now: Date,
  ): Promise<"queued" | "duplicate">;
  claim(now: Date): Promise<AppChatTask | null>;
  finish(
    id: string,
    status: "done" | "denied" | "unknown",
    now: Date,
  ): Promise<void>;
}

export const appChatTaskId = (historyId: string) => `app:${historyId}`;
