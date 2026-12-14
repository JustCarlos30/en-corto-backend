import { randomUUID } from "node:crypto";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openAssistantStore } from "./assistant/store.js";
import { openChargeRequests } from "./payments/charge-requests.js";
import { openPatientDirectory } from "./payments/directory.js";
import { openPaymentStore } from "./payments/store.js";

// Integración de la API v1: cola de cancelar (el api no escribe cobros),
// vencimientos de planes por avisar y `publicId` por teléfono. Mongo real.
const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("integración v1 contra Mongo real", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-14T18:00:00Z");
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`v1integ_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("cola de cancelar: idempotente mientras está abierta, reclamo único, aislada", async () => {
    const queue = await openChargeRequests(db, {
      businessId: "b",
      mode: "live",
    });
    const other = await openChargeRequests(db, {
      businessId: "b2",
      mode: "live",
    });
    const first = await queue.enqueueCancel({
      chargeId: "c1",
      operatorId: "op",
      now,
    });
    const again = await queue.enqueueCancel({
      chargeId: "c1",
      operatorId: "op",
      now,
    });
    expect(again.id).toBe(first.id);
    expect(await other.claim(now)).toBeNull();
    const claimed = await queue.claim(now);
    expect(claimed).toMatchObject({ id: first.id, status: "processing" });
    expect(await queue.claim(now)).toBeNull();
    await queue.finish(first.id, "cancelled", now);
    expect(await queue.get(first.id)).toMatchObject({
      status: "done",
      result: "cancelled",
    });
    // Cerrado el pedido, uno nuevo es otro pedido.
    const next = await queue.enqueueCancel({
      chargeId: "c1",
      operatorId: "op",
      now,
    });
    expect(next.id).not.toBe(first.id);
    // Un reclamo abandonado vuelve a la cola al vencer el lease.
    await queue.claim(now);
    expect(await queue.claim(new Date(now.getTime() + 61_000))).toMatchObject({
      id: next.id,
    });
  });

  it("planes vencidos: se avisan una vez y solo si nadie decidió", async () => {
    const store = await openAssistantStore(db, {
      businessId: "b",
      mode: "live",
    });
    const step = {
      n: 1,
      kind: "remember" as const,
      subject: "Ana",
      fact: "tardes",
      summary: "🧠",
    };
    for (const id of ["p1", "p2"])
      await store.savePlan({
        id,
        operatorId: id === "p1" ? "op1" : "op2",
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 600_000).toISOString(),
        steps: [step],
        source: "app",
      });
    await store.rejectPlan("op2", now, { planId: "p2" });
    expect(await store.claimExpiredPlans(now, 10)).toEqual([]);
    const later = new Date(now.getTime() + 601_000);
    const expired = await store.claimExpiredPlans(later, 10);
    expect(expired.map((p) => p.id)).toEqual(["p1"]);
    expect(await store.claimExpiredPlans(later, 10)).toEqual([]);
  });

  it("idsByPhone da el mismo publicId que la lista de pacientes", async () => {
    const scope = { businessId: "b", mode: "live" as const };
    const payments = await openPaymentStore(db, scope);
    await payments.savePatient(
      { alias: "Ana", phone: "5512345678", consent: true, reminders: true },
      "op",
      now,
    );
    const directory = await openPatientDirectory(db, scope);
    const page = await directory.page({ limit: 10 });
    const ids = await directory.idsByPhone(["5512345678", "5500000000"]);
    expect(ids.get("5512345678")).toBe(page?.items[0]?.id);
    expect(ids.has("5500000000")).toBe(false);
    const other = await openPatientDirectory(db, {
      ...scope,
      businessId: "b2",
    });
    expect((await other.idsByPhone(["5512345678"])).size).toBe(0);
  });
});
