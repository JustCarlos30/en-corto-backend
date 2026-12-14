import { randomUUID } from "node:crypto";
import type { Charge } from "@encorto/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPaymentStore } from "./payments/store.js";

// Lista de cobros por rango, estado y cursor (API v1). Mongo real o se salta.
const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("payment store list against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-14T18:00:00Z");
  const charge = (
    id: string,
    appointmentAt: string,
    status: Charge["status"] = "draft",
  ): Charge => ({
    id,
    operatorId: "op",
    patient: {
      alias: "Ana",
      phone: "5512345678",
      consent: true,
      reminders: true,
    },
    amountMinor: 65000,
    concept: "Consulta",
    appointmentAt,
    createdAt: now.toISOString(),
    draftExpiresAt: new Date(now.getTime() + 600_000).toISOString(),
    status,
    attendance: "scheduled",
  });
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`payments_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("filters by local day range and status, newest first, with a cursor", async () => {
    const store = await openPaymentStore(db, { businessId: "b", mode: "live" });
    const other = await openPaymentStore(db, {
      businessId: "b2",
      mode: "live",
    });
    await store.draft(charge("a000000000000001", "2026-12-13T10:00:00-06:00"));
    await store.draft(
      charge("a000000000000002", "2026-12-14T09:00:00-06:00", "verified"),
    );
    await store.draft(charge("a000000000000003", "2026-12-14T09:00:00-06:00"));
    await store.draft(charge("a000000000000004", "2026-12-15T23:30:00-06:00"));
    await other.draft(charge("b000000000000001", "2026-12-14T09:00:00-06:00"));

    const ids = (cs: Charge[]) => cs.map((c) => c.id);
    expect(
      ids(await store.list({ from: "2026-12-14", to: "2026-12-15" })),
    ).toEqual(["a000000000000004", "a000000000000002", "a000000000000003"]);
    expect(ids(await store.list({ status: "verified" }))).toEqual([
      "a000000000000002",
    ]);
    expect(ids(await store.list({ day: "2026-12-13" }))).toEqual([
      "a000000000000001",
    ]);
    const first = await store.list({ limit: 2 });
    expect(ids(first)).toEqual(["a000000000000004", "a000000000000002"]);
    const last = first[1];
    if (!last) throw new Error();
    expect(
      ids(
        await store.list({
          limit: 2,
          after: { appointmentAt: last.appointmentAt, id: last.id },
        }),
      ),
    ).toEqual(["a000000000000003", "a000000000000001"]);
  });
});
