import { createEventFanout, type EventOutbox } from "@encorto/application";
import type { EventsDeps } from "../routes/events.js";

// Composición de /v1/events (DECISIONS.md, D4): un sondeador por proceso
// sobre el outbox de Mongo. main.ts arma `deps.v1.events` con `deps` y llama
// a `start` con la señal de apagado; ver el PR para el cableado exacto.
export function createEventsComposition(options: {
  outbox: EventOutbox;
  /** APP_EVENTS_POLL_MS (por omisión 1000). */
  pollMs: number;
  now?: () => Date;
  onError?: () => void;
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
        options.onError ?? (() => console.error("Event poll failed")),
      ),
  };
}
