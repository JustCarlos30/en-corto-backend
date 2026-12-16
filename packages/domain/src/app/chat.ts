// Historial durable del chat con el asistente, compartido por WhatsApp y la app.
// No es la conversación de contexto del modelo (8 turnos, 30 min): es lo que la
// operadora ve. Ver DECISIONS.md (D6).

export type ChatChannel = "whatsapp" | "app";
export type ChatRole = "operadora" | "asistente";
/** Estado de un mensaje de la operadora desde la app (cola del worker). */
export type ChatStatus = "queued" | "done" | "failed";

/**
 * Rol del equipo que firma un mensaje del asistente (D38). Son los mismos
 * seis que muestran la app y la web. Sin él, el cliente decide (En Corto).
 */
export type ChatAgent =
  | "encorto"
  | "agenda"
  | "quien"
  | "memoria"
  | "banco"
  | "recordatorio";

export const CHAT_AGENTS: readonly ChatAgent[] = [
  "encorto",
  "agenda",
  "quien",
  "memoria",
  "banco",
  "recordatorio",
];

export type ChatMessage = {
  id: string;
  businessId: string;
  operatorId: string;
  role: ChatRole;
  channel: ChatChannel;
  text: string;
  /** Quién del equipo lo firma (solo mensajes del asistente, D38). */
  agent?: ChatAgent;
  /** Plan que propuso esta respuesta, si hubo pasos. */
  planId?: string;
  /** Solo mensajes de la operadora desde la app. */
  status?: ChatStatus;
  at: string;
};

/** Largo máximo de un mensaje de la operadora desde la app. */
export const CHAT_TEXT_MAX = 2000;

export const validChatText = (text: unknown): text is string =>
  typeof text === "string" &&
  text.trim().length > 0 &&
  text.length <= CHAT_TEXT_MAX;

/** Días que se guarda el historial (TTL en Mongo); ver DECISIONS.md (D6). */
export const CHAT_RETENTION_DAYS = 90;

/** Largo máximo de `clientId` (idempotencia del POST). */
export const CHAT_CLIENT_ID_MAX = 64;
