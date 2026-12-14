import { describe, expect, it } from "vitest";
import { memoryAppSessions, memoryEventOutbox } from "./memory.js";

const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 0, min));

describe("in-memory v1 fakes", () => {
  it("rotates refresh tokens and revokes the family on reuse", async () => {
    const store = memoryAppSessions();
    await store.open({
      operatorId: "op",
      phone: "5512345678",
      scope: "operator",
      accessHash: "a1",
      refreshHash: "r1",
      now: at(0),
      accessExpiresAt: at(15),
      refreshExpiresAt: at(60),
    });
    const next = {
      accessHash: "a2",
      refreshHash: "r2",
      accessExpiresAt: at(20),
      refreshExpiresAt: at(60),
    };
    expect((await store.rotate("r1", next, at(5))).status).toBe("rotated");
    expect(await store.access("a1", at(6))).toBeNull();
    expect(await store.access("a2", at(6))).toMatchObject({ operatorId: "op" });
    expect((await store.rotate("r1", next, at(7))).status).toBe("reused");
    expect(await store.access("a2", at(8))).toBeNull();
  });

  it("reads outbox events after a cursor, scoped by business", async () => {
    const outbox = memoryEventOutbox();
    const start = await outbox.since("b1", "op", null, 10);
    await outbox.publish(
      {
        businessId: "b2",
        type: "plan.created",
        data: { planId: "p", steps: 1, expiresAt: "x" },
      },
      at(1),
    );
    await outbox.publish(
      {
        businessId: "b1",
        type: "charge.updated",
        data: { chargeId: "c", status: "pending" },
      },
      at(2),
    );
    const page = await outbox.since("b1", "op", start.cursor, 10);
    expect(page.events.map((e) => e.type)).toEqual(["charge.updated"]);
  });
});
