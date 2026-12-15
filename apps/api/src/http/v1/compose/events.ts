import {
  createEventFanout,
  type EventOutbox,
  errorTag,
  rateLimitedLog,
} from "@encorto/application";
import type { EventsDeps } from "../routes/events.js";

/**
 * Falla del sondeo: una línea por motivo y por minuto (el sondeo corre cada
 * segundo), con la clase del error y, si es de permisos de Mongo, la acción y
 * la colección. Nunca el mensaje crudo del error.
 */
export function eventPollErrorLog(
  log: (line: string) => void = (line) => console.error(line),
  windowMs = 60_000,
  now: () => number = Date.now,
): (error: unknown) => void {
  const once = rateLimitedLog(log, windowMs, now);
  return (error) => {
    const tag = errorTag(error);
    once(tag, `Event poll failed: ${tag}`);
  };
}

// Composición de /v1/events (DECISIONS.md, D4): un sondeador por proceso
// sobre el outbox de Mongo. main.ts arma `deps.v1.events` con `deps` y llama
// a `start` con la señal de apagado; ver el PR para el cableado exacto.
export function createEventsComposition(options: {
  outbox: EventOutbox;
  /** APP_EVENTS_POLL_MS (por omisión 1000). */
  pollMs: number;
  now?: () => Date;
  onError?: (error: unknown) => void;
}): { deps: EventsDeps; start(signal: AbortSignal): void } {
  const fanout = createEventFanout({
    outbox: options.outbox,
    now: options.now ?? (() => new Date()),
  });
  return {
    deps: { fanout },
    start: (signal) =>
      fanout.start(
        signal,
        options.pollMs,
        options.onError ?? eventPollErrorLog(),
      ),
  };
}
