import type { AppEvent } from "@encorto/domain";
import type { EventOutbox } from "../ports/event-outbox.js";

// Un sondeador por proceso del api (DECISIONS.md, D4): lee el outbox de todos
// los consultorios por cursor y reparte a las conexiones SSE abiertas.
//
// Huecos: dos `publish` pueden confirmarse fuera de orden (el seq 5 visible
// antes que el 4). El cursor no pasa de un hueco hasta que aparece o pasan
// EVENT_GAP_MS; sin esto el 4 se perdería para siempre.
// Reanudar (`Last-Event-ID`): lo que ya pasó por el sondeador se repite con
// `since` (solo hasta su cursor); lo nuevo llega en vivo. Así una reanudación
// nunca salta un hueco que el sondeador todavía espera.

export const EVENT_GAP_MS = 5_000;
const BATCH = 500;
const REPLAY_PAGE = 200;
/** Más que esto por reanudar: mejor `reset` y recargar por REST. */
const REPLAY_MAX = 2_000;

export type EventSubscriber = {
  businessId: string;
  operatorId: string;
  send(event: AppEvent): void;
  /** El cursor venció o no es válido: la app recarga por REST. */
  reset(): void;
};

export interface EventFanout {
  /** Una vuelta del sondeador (la primera solo fija la cabeza). */
  poll(): Promise<void>;
  /** Suscribe y repite desde `lastEventId`; devuelve cómo desuscribirse. */
  subscribe(
    subscriber: EventSubscriber,
    lastEventId: string | null,
  ): Promise<() => void>;
  /** Sondea cada `pollMs` hasta que se aborte `signal`. */
  start(
    signal: AbortSignal,
    pollMs: number,
    onError?: (error: unknown) => void,
  ): void;
  /** Conexiones abiertas (métricas y pruebas). */
  size(): number;
}

type Entry = {
  subscriber: EventSubscriber;
  /** Último seq enviado (o que el cliente ya tiene). */
  last: number;
  /** Eventos en vivo que llegan mientras se repite el historial. */
  buffer: AppEvent[] | null;
};

const seqOf = (id: string): number | null =>
  /^\d{1,15}$/.test(id) ? Number(id) : null;
export const eventCursor = (seq: number) => String(seq).padStart(12, "0");

const visible = (event: AppEvent, s: EventSubscriber) =>
  event.businessId === s.businessId &&
  (event.operatorId === undefined || event.operatorId === s.operatorId);

export function createEventFanout(d: {
  outbox: EventOutbox;
  now: () => Date;
  gapMs?: number;
}): EventFanout {
  const gapMs = d.gapMs ?? EVENT_GAP_MS;
  const entries = new Set<Entry>();
  let head: number | null = null;
  let gapSince: number | null = null;
  let running: Promise<void> | null = null;

  const safeSend = (entry: Entry, event: AppEvent) => {
    try {
      entry.subscriber.send(event);
    } catch {
      // Una conexión rota no detiene el reparto a las demás.
    }
  };

  const deliver = (event: AppEvent, seq: number) => {
    for (const entry of entries) {
      if (!visible(event, entry.subscriber)) continue;
      if (entry.buffer) entry.buffer.push(event);
      else if (seq > entry.last) {
        entry.last = seq;
        safeSend(entry, event);
      }
    }
  };

  const step = async () => {
    if (head === null) {
      head = seqOf((await d.outbox.tail(null, BATCH)).cursor) ?? 0;
      return;
    }
    const { events } = await d.outbox.tail(eventCursor(head), BATCH);
    const now = d.now().getTime();
    // Sin await dentro: avanzar la cabeza y repartir es atómico frente a subscribe.
    for (const event of events) {
      const seq = seqOf(event.id);
      if (seq === null || seq <= head) continue;
      if (seq !== head + 1) {
        gapSince ??= now;
        if (now - gapSince < gapMs) break;
      }
      gapSince = null;
      head = seq;
      deliver(event, seq);
    }
  };

  const poll = () => {
    running ??= step().finally(() => {
      running = null;
    });
    return running;
  };

  /** Repite lo que el cliente no tiene, hasta `upTo`; null = reset. */
  const replay = async (
    s: EventSubscriber,
    entry: Entry,
    lastEventId: string,
    upTo: number,
  ): Promise<number | null> => {
    const clientSeq = seqOf(lastEventId);
    if (clientSeq === null) return null;
    let cursor = lastEventId;
    let sent = 0;
    for (;;) {
      const page = await d.outbox.since(
        s.businessId,
        s.operatorId,
        cursor,
        REPLAY_PAGE,
      );
      if (page.reset) return null;
      for (const event of page.events) {
        const seq = seqOf(event.id);
        if (seq === null || seq > upTo) return clientSeq;
        if (!visible(event, s)) continue;
        safeSend(entry, event);
        sent++;
      }
      if (page.events.length < REPLAY_PAGE || page.cursor === cursor)
        return clientSeq;
      if (sent >= REPLAY_MAX) return null;
      cursor = page.cursor;
    }
  };

  return {
    poll,
    async subscribe(subscriber, lastEventId) {
      if (head === null) await poll();
      const upTo = head ?? 0;
      const entry: Entry = { subscriber, last: upTo, buffer: [] };
      entries.add(entry);
      const unsubscribe = () => {
        entries.delete(entry);
      };
      try {
        if (lastEventId !== null) {
          const clientSeq = await replay(subscriber, entry, lastEventId, upTo);
          if (clientSeq === null) subscriber.reset();
          else entry.last = Math.max(upTo, clientSeq);
        }
      } catch (error) {
        unsubscribe();
        throw error;
      }
      const buffered = entry.buffer ?? [];
      entry.buffer = null;
      for (const event of buffered) {
        const seq = seqOf(event.id) ?? 0;
        if (seq <= entry.last) continue;
        entry.last = seq;
        safeSend(entry, event);
      }
      return unsubscribe;
    },
    start(signal, pollMs, onError) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const loop = () => {
        if (signal.aborted) return;
        poll()
          .catch((error: unknown) => onError?.(error))
          .finally(() => {
            if (!signal.aborted) timer = setTimeout(loop, pollMs);
          });
      };
      signal.addEventListener("abort", () => clearTimeout(timer), {
        once: true,
      });
      loop();
    },
    size: () => entries.size,
  };
}
