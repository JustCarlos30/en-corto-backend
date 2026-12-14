// /v1 · Chat con el asistente desde la app; la respuesta llega asíncrona (DECISIONS.md D6).
// Contrato: docs/api/openapi.yaml. POST guarda en ChatHistoryStore y encola en la cola del worker (como un mensaje de WhatsApp con canal `app`); responde 202. La respuesta llega por `chat.message` en /v1/events.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.chat`); las define quien lo implemente. */
export type ChatDeps = Record<string, never>;

// GET /v1/chat/messages
export const listChatMessages = operation<"operator">({
  operationId: "listChatMessages",
  method: "GET",
  path: "/chat/messages",
  auth: "operator",
  handler: async () => notImplemented(),
});

// POST /v1/chat/messages
export const sendChatMessage = operation<"operator">({
  operationId: "sendChatMessage",
  method: "POST",
  path: "/chat/messages",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const chatOperations: V1Operation[] = [
  listChatMessages,
  sendChatMessage,
];
