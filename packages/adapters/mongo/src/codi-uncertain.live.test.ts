import { type Charge, UNCERTAIN_GRACE_MS } from "@encorto/application";
import { afterAll, describe, expect, it } from "vitest";
import { connectTemplateStore } from "./index.js";

// D31: un cobro en `unknown` vence solo cuando su solicitud pasó con margen,
// contra un Mongo real (MONGO_TEST_URI). Sin él se salta.
const uri = process.env.MONGO_TEST_URI;
const now = new Date("2026-12-10T18:00:00Z");
const business = "c0123456789abcdef0457";

describe.skipIf(!uri)(
  "unknown charge expires on its own (live Mongo)",
  async () => {
    const mongo = uri
      ? await connectTemplateStore(uri, {
          businessId: "platform",
          mode: "preview",
        })
      : undefined;
    afterAll(() => mongo?.close());

    it("stays unknown within the grace, then expires once", async () => {
      if (!mongo) throw new Error();
      const store = await mongo.forBusiness(business).openPaymentStore();
      const id = `u${Date.now().toString(16).padStart(15, "0")}`.slice(0, 16);
      const charge: Charge = {
        id,
        operatorId: "op-u",
        patient: {
          alias: "Ana",
          phone: "5500000003",
          consent: true,
          reminders: true,
        },
        amountMinor: 55000,
        concept: "Consulta",
        appointmentAt: "2026-12-11T17:00-06:00",
        createdAt: now.toISOString(),
        draftExpiresAt: new Date(now.getTime() + 600_000).toISOString(),
        status: "draft",
        attendance: "scheduled",
      };
      await store.draft(charge);
      await store.approve(id, "op-u", now);
      await store.creationResult(id, { status: "unknown" }, now);
      expect((await store.get(id))?.status).toBe("unknown");
      const expires = now.getTime() + 600_000;
      // Vencida pero dentro del margen: sigue en unknown.
      expect(
        await store.expireUncertain?.(
          new Date(expires + UNCERTAIN_GRACE_MS - 1000),
        ),
      ).toEqual([]);
      const done = await store.expireUncertain?.(
        new Date(expires + UNCERTAIN_GRACE_MS + 1000),
      );
      expect(done?.map((c) => [c.id, c.status])).toEqual([[id, "expired"]]);
      expect((await store.get(id))?.status).toBe("expired");
      // Una sola vez.
      expect(
        await store.expireUncertain?.(new Date(expires + 3_600_000)),
      ).toEqual([]);
    });
  },
);
