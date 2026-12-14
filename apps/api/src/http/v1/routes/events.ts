// /v1 · Eventos en vivo por SSE leídos del outbox de Mongo (DECISIONS.md D4).
// Contrato: docs/api/openapi.yaml. Un sondeador por proceso (EventFanout)
// reparte a las conexiones abiertas; `Last-Event-ID` reanuda; `: ping` cada
// 25 s mantiene viva la conexión tras el balanceador y se corta a los 10 min
// (el cliente reconecta). El bearer solo viaja en la cabecera Authorization.
import type { AppEvent, EventFanout } from "@encorto/application";
import { V1Error } from "../errors.js";
import { need } from "../http.js";
import { operation, type V1Operation } from "../types.js";

export const EVENTS_PING_MS = 25_000;
export const EVENTS_MAX_MS = 10 * 60_000;

/** Deps de este recurso (`deps.v1.events`). */
export type EventsDeps = {
  fanout: EventFanout;
  /** Solo pruebas: intervalo del ping y duración máxima de la conexión. */
  pingMs?: number;
  maxMs?: number;
};

/** Lo que ve el cliente: `AppEvent` del contrato, sin consultorio ni destinataria. */
const frame = (e: AppEvent) =>
  `id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify({
    id: e.id,
    type: e.type,
    at: e.at,
    data: e.data,
  })}\n\n`;

const RESET = "event: reset\ndata: {}\n\n";

function lastEventId(raw: string | string[] | undefined): string | null {
  const value = typeof raw === "string" ? raw.trim() : "";
  // Un cursor raro no es error: el sondeador responde con `reset`.
  return value ? value.slice(0, 64) : null;
}

// GET /v1/events
export const streamEvents = operation<"operator">({
  operationId: "streamEvents",
  method: "GET",
  path: "/events",
  auth: "operator",
  handler: async (ctx) => {
    const d = need(ctx.deps.events);
    const { req, res, caller } = ctx;
    let closed = false;
    // Hasta abrir el flujo, lo que llegue (historial o vivo) se acumula.
    let pending: string[] | null = [];
    const write = (chunk: string) => {
      if (closed) return;
      if (pending) pending.push(chunk);
      else res.write(chunk);
    };
    let unsubscribe = () => {};
    let resolveDone = () => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const timers: {
      ping?: ReturnType<typeof setInterval>;
      max?: ReturnType<typeof setTimeout>;
    } = {};
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timers.ping);
      clearTimeout(timers.max);
      unsubscribe();
      if (!res.writableEnded) res.end();
      resolveDone();
    };
    req.on("close", close);
    res.on("close", close);
    res.on("error", close);
    try {
      unsubscribe = await d.fanout.subscribe(
        {
          businessId: caller.businessId,
          operatorId: caller.operatorId,
          send: (event) => write(frame(event)),
          reset: () => write(RESET),
        },
        lastEventId(req.headers["last-event-id"]),
      );
    } catch {
      closed = true;
      throw new V1Error("unavailable");
    }
    if (closed) {
      unsubscribe();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    res.write(`retry: 3000\n\n${pending.join("")}`);
    pending = null;
    timers.ping = setInterval(
      () => write(": ping\n\n"),
      d.pingMs ?? EVENTS_PING_MS,
    );
    timers.max = setTimeout(close, d.maxMs ?? EVENTS_MAX_MS);
    await done;
  },
});

export const eventsOperations: V1Operation[] = [streamEvents];
