import { describe, expect, it } from "vitest";
import {
  type AppEvent,
  createEventFanout,
  type EventOutbox,
  eventCursor,
  memoryEventOutbox,
} from "./index.js";

const t0 = new Date("2026-12-14T18:00:00Z");

const ev = (seq: number, businessId = "b1", operatorId?: string): AppEvent => ({
  id: eventCursor(seq),
  businessId,
  ...(operatorId ? { operatorId } : {}),
  type: "charge.updated",
  at: t0.toISOString(),
  data: { chargeId: `c${seq}`, status: "pending" },
});

/** Outbox cuyo contenido controla la prueba (para simular huecos). */
function scripted(initial: AppEvent[] = []) {
  const rows = [...initial];
  let head = rows.length;
  const outbox: EventOutbox = {
    async publish() {
      throw new Error("no usado");
    },
    async since(businessId, operatorId, cursor, limit) {
      if (cursor === null) return { events: [], cursor: eventCursor(head) };
      const page = rows
        .filter(
          (e) =>
            e.id > cursor &&
            e.businessId === businessId &&
            (!e.operatorId || e.operatorId === operatorId),
        )
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit);
      return { events: page, cursor: page.at(-1)?.id ?? cursor };
    },
    async tail(cursor, limit) {
      if (cursor === null) return { events: [], cursor: eventCursor(head) };
      const page = rows
        .filter((e) => e.id > cursor)
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit);
      return { events: page, cursor: page.at(-1)?.id ?? cursor };
    },
    async claimForPush() {
      return [];
    },
  };
  return {
    outbox,
    add(event: AppEvent) {
      rows.push(event);
      head = Math.max(head, Number(event.id));
    },
  };
}

function collector(businessId = "b1", operatorId = "op-1") {
  const got: string[] = [];
  let resets = 0;
  return {
    sub: {
      businessId,
      operatorId,
      send: (e: AppEvent) => got.push(e.id),
      reset: () => {
        resets++;
      },
    },
    got,
    resets: () => resets,
  };
}

describe("sondeador de eventos (D4)", () => {
  it("reparte solo al consultorio y a la operadora destinataria", async () => {
    const outbox = memoryEventOutbox();
    const fanout = createEventFanout({ outbox, now: () => t0 });
    const mine = collector("b1", "op-1");
    const other = collector("b2", "op-9");
    const colleague = collector("b1", "op-2");
    await fanout.subscribe(mine.sub, null);
    await fanout.subscribe(other.sub, null);
    await fanout.subscribe(colleague.sub, null);
    await outbox.publish(
      {
        businessId: "b1",
        operatorId: "op-1",
        type: "charge.updated",
        data: { chargeId: "x", status: "verified" },
      },
      t0,
    );
    await outbox.publish(
      {
        businessId: "b1",
        type: "plan.created",
        data: { planId: "p", steps: 1, expiresAt: t0.toISOString() },
      },
      t0,
    );
    await fanout.poll();
    expect(mine.got).toEqual([eventCursor(1), eventCursor(2)]);
    expect(colleague.got).toEqual([eventCursor(2)]);
    expect(other.got).toEqual([]);
  });

  it("no avanza más allá de un hueco hasta que aparece o pasan 5 s", async () => {
    let now = t0;
    const s = scripted();
    const fanout = createEventFanout({ outbox: s.outbox, now: () => now });
    const c = collector();
    await fanout.subscribe(c.sub, null);
    s.add(ev(2));
    await fanout.poll();
    expect(c.got).toEqual([]);
    // Llega el 1 (confirmado tarde): salen los dos, en orden.
    s.add(ev(1));
    await fanout.poll();
    expect(c.got).toEqual([eventCursor(1), eventCursor(2)]);
    // Hueco que nunca se llena (el 3 se perdió al insertar): se salta a los 5 s.
    s.add(ev(4));
    await fanout.poll();
    now = new Date(t0.getTime() + 4_000);
    await fanout.poll();
    expect(c.got).toHaveLength(2);
    now = new Date(t0.getTime() + 5_000);
    await fanout.poll();
    expect(c.got).toEqual([eventCursor(1), eventCursor(2), eventCursor(4)]);
  });

  it("reanuda con Last-Event-ID sin duplicar ni saltar", async () => {
    const outbox = memoryEventOutbox();
    const fanout = createEventFanout({ outbox, now: () => t0 });
    await fanout.poll();
    const publish = () =>
      outbox.publish(
        {
          businessId: "b1",
          type: "chat.message",
          data: { messageId: "m", role: "asistente" },
        },
        t0,
      );
    await publish();
    await publish();
    await publish();
    await fanout.poll();
    const c = collector();
    await fanout.subscribe(c.sub, eventCursor(1));
    expect(c.got).toEqual([eventCursor(2), eventCursor(3)]);
    await publish();
    await fanout.poll();
    expect(c.got).toEqual([eventCursor(2), eventCursor(3), eventCursor(4)]);
    expect(c.resets()).toBe(0);
  });

  it("la reanudación no pasa del cursor del sondeador (hueco pendiente)", async () => {
    const s = scripted([ev(1)]);
    const fanout = createEventFanout({ outbox: s.outbox, now: () => t0 });
    await fanout.poll();
    s.add(ev(3));
    await fanout.poll(); // espera al 2
    const c = collector();
    await fanout.subscribe(c.sub, eventCursor(1));
    expect(c.got).toEqual([]);
    s.add(ev(2));
    await fanout.poll();
    expect(c.got).toEqual([eventCursor(2), eventCursor(3)]);
  });

  it("cursor vencido o inválido → reset y sigue en vivo", async () => {
    const outbox = memoryEventOutbox();
    const fanout = createEventFanout({
      outbox: {
        ...outbox,
        since: async () => ({ events: [], cursor: "x", reset: true }),
      },
      now: () => t0,
    });
    const c = collector();
    await fanout.subscribe(c.sub, eventCursor(1));
    expect(c.resets()).toBe(1);
    const bad = collector();
    await fanout.subscribe(bad.sub, "no-es-cursor");
    expect(bad.resets()).toBe(1);
    expect(fanout.size()).toBe(2);
  });

  it("desuscribir deja de enviar", async () => {
    const outbox = memoryEventOutbox();
    const fanout = createEventFanout({ outbox, now: () => t0 });
    const c = collector();
    const off = await fanout.subscribe(c.sub, null);
    off();
    await outbox.publish(
      {
        businessId: "b1",
        type: "chat.message",
        data: { messageId: "m", role: "asistente" },
      },
      t0,
    );
    await fanout.poll();
    expect(c.got).toEqual([]);
    expect(fanout.size()).toBe(0);
  });
});
