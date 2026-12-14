import type { ChatMessage } from "@encorto/domain";

// Historial durable del chat con el asistente (DECISIONS.md, D6). Lo escriben
// el api (mensaje de la operadora desde la app) y el worker (respuestas y
// mensajes por WhatsApp).

export interface ChatHistoryStore {
  append(message: Omit<ChatMessage, "id">, now: Date): Promise<ChatMessage>;
  /** Más reciente primero; `before` es el cursor que devolvió la página previa. */
  page(
    businessId: string,
    operatorId: string,
    options: { before?: string; limit: number },
  ): Promise<{ messages: ChatMessage[]; next: string | null }>;
}
