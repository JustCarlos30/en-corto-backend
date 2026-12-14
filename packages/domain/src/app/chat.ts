// Historial durable del chat con el asistente, compartido por WhatsApp y la app.
// No es la conversación de contexto del modelo (8 turnos, 30 min): es lo que la
// operadora ve. Ver DECISIONS.md (D6).

export type ChatChannel = "whatsapp" | "app";
export type ChatRole = "operadora" | "asistente";

export type ChatMessage = {
  id: string;
  businessId: string;
  operatorId: string;
  role: ChatRole;
  channel: ChatChannel;
  text: string;
  /** Plan que propuso esta respuesta, si hubo pasos. */
  planId?: string;
  at: string;
};

/** Largo máximo de un mensaje de la operadora desde la app. */
export const CHAT_TEXT_MAX = 2000;

export const validChatText = (text: unknown): text is string =>
  typeof text === "string" &&
  text.trim().length > 0 &&
  text.length <= CHAT_TEXT_MAX;
