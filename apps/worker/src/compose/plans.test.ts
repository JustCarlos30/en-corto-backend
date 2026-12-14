import { type Charge, memoryEventOutbox } from "@encorto/application";
import { describe, expect, it } from "vitest";
import { chargeUpdatedPublisher } from "./plans.js";

describe("chargeUpdatedPublisher", () => {
  it("publica charge.updated una vez por cobro tocado, solo id y estado", async () => {
    const events = memoryEventOutbox();
    const charge = { id: "a000000000000001", status: "pending" } as Charge;
    const publish = chargeUpdatedPublisher({
      businessId: "biz-1",
      store: { get: async (id) => (id === charge.id ? charge : null) },
      events,
      now: () => new Date("2026-12-14T18:00:00Z"),
    });
    await publish([
      { n: 1, kind: "charge", chargeId: charge.id, summary: "s" },
      { n: 2, kind: "remind", id: charge.id, at: "x", summary: "s" },
      { n: 3, kind: "remind", id: "ffffffffffffffff", at: "x", summary: "s" },
      { n: 4, kind: "remember", subject: "A", fact: "b", summary: "s" },
    ]);
    expect(events.events).toEqual([
      expect.objectContaining({
        businessId: "biz-1",
        type: "charge.updated",
        data: { chargeId: charge.id, status: "pending" },
      }),
    ]);
  });
});
