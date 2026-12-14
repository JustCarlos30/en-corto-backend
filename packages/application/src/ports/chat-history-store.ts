import type { ChatMessage, ChatStatus } from "@encorto/domain";

// Historial durable del chat con el asistente (DECISIONS.md, D6). Lo escriben
// el api (mensaje de la operadora desde la app) y el worker (respuestas y
// mensajes por WhatsApp). Solo texto de la conversación operadora↔asistente:
// nunca medios ni su contenido. Retención: CHAT_RETENTION_DAYS (TTL).

export interface ChatHistoryStore {
  append(message: Omit<ChatMessage, "id">, now: Date): Promise<ChatMessage>;
  /**
   * Igual que `append`, pero idempotente por `clientId` (por consultorio y
   * operadora): si ya existe, devuelve el guardado y `created: false`.
   */
  appendOnce(
    message: Omit<ChatMessage, "id">,
    clientId: string,
    now: Date,
  ): Promise<{ message: ChatMessage; created: boolean }>;
  /** Cambia el estado de un mensaje de la operadora desde la app. */
  setStatus(
    businessId: string,
    id: string,
    status: ChatStatus,
    now: Date,
  ): Promise<void>;
  /**
   * Más reciente primero; `before` es el cursor que devolvió la página previa.
   * Un cursor mal formado lanza `InvalidChatCursor`.
   */
  page(
    businessId: string,
    operatorId: string,
    options: { before?: string; limit: number },
  ): Promise<{ messages: ChatMessage[]; next: string | null }>;
}

export class InvalidChatCursor extends Error {
  constructor() {
    super("Cursor de chat inválido");
  }
}
