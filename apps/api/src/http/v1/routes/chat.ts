// /v1 · Chat con el asistente desde la app; la respuesta llega asíncrona (DECISIONS.md D6).
// Contrato: docs/api/openapi.yaml. POST guarda en ChatHistoryStore y encola en la cola del worker (como un mensaje de WhatsApp con canal `app`); responde 202. La respuesta llega por `chat.message` en /v1/events.
import {
  type AppChatQueue,
  CHAT_CLIENT_ID_MAX,
  CHAT_TEXT_MAX,
  type ChatHistoryStore,
  type EventOutbox,
  InvalidChatCursor,
  chatMessageWire,
  sendAppChatMessage,
  validChatText,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, page, pageLimit, readJson, send, throttle } from "../http.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.chat`); ver compose/chat.ts. */
export type ChatDeps = {
  history: ChatHistoryStore;
  queue: AppChatQueue;
  events: EventOutbox;
};

const CURSOR_MAX = 200;
const FIELDS = new Set(["text", "clientId"]);

// GET /v1/chat/messages
export const listChatMessages = operation<"operator">({
  operationId: "listChatMessages",
  method: "GET",
  path: "/chat/messages",
  auth: "operator",
  handler: async (ctx) => {
    const chat = need(ctx.deps.chat);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const cursor = ctx.query.get("cursor") ?? undefined;
    if (cursor !== undefined && (!cursor || cursor.length > CURSOR_MAX))
      throw new V1Error("bad_request", "cursor inválido.");
    const limit = pageLimit(ctx.query);
    try {
      const result = await chat.history.page(
        ctx.caller.businessId,
        ctx.caller.operatorId,
        { ...(cursor ? { before: cursor } : {}), limit },
      );
      send(ctx, 200, page(result.messages.map(chatMessageWire), result.next));
    } catch (error) {
      if (error instanceof InvalidChatCursor)
        throw new V1Error("bad_request", "cursor inválido.");
      throw error;
    }
  },
});

// POST /v1/chat/messages
export const sendChatMessage = operation<"operator">({
  operationId: "sendChatMessage",
  method: "POST",
  path: "/chat/messages",
  auth: "operator",
  handler: async (ctx) => {
    const chat = need(ctx.deps.chat);
    await throttle(ctx, "chat", ctx.caller.operatorId);
    const body = await readJson(ctx);
    if (Object.keys(body).some((k) => !FIELDS.has(k)))
      throw new V1Error("unprocessable", "Solo se acepta text y clientId.");
    if (!validChatText(body.text))
      throw new V1Error(
        "unprocessable",
        `Escribe un mensaje de 1 a ${CHAT_TEXT_MAX} caracteres.`,
      );
    const clientId = body.clientId;
    if (
      clientId !== undefined &&
      (typeof clientId !== "string" ||
        clientId.length < 1 ||
        clientId.length > CHAT_CLIENT_ID_MAX)
    )
      throw new V1Error("unprocessable", "clientId inválido.");
    const message = await sendAppChatMessage({
      ...chat,
      caller: {
        businessId: ctx.caller.businessId,
        operatorId: ctx.caller.operatorId,
        ...(ctx.caller.sessionId ? { sessionId: ctx.caller.sessionId } : {}),
      },
      text: body.text,
      ...(clientId ? { clientId } : {}),
      now: ctx.clock.date(),
    });
    send(ctx, 202, chatMessageWire(message));
  },
});

export const chatOperations: V1Operation[] = [
  listChatMessages,
  sendChatMessage,
];
