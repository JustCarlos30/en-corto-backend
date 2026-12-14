// /v1 · Eventos en vivo por SSE leídos del outbox de Mongo (DECISIONS.md D4).
// Contrato: docs/api/openapi.yaml. EventOutbox.since con `Last-Event-ID`; sondeo cada ~1 s, comentario `: ping` cada 25 s, corte a los 10 min. El ping mantiene viva la conexión tras el balanceador (timeout de inactividad).
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.events`); las define quien lo implemente. */
export type EventsDeps = Record<string, never>;

// GET /v1/events
export const streamEvents = operation<"operator">({
  operationId: "streamEvents",
  method: "GET",
  path: "/events",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const eventsOperations: V1Operation[] = [streamEvents];
