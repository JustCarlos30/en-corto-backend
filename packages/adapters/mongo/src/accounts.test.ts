import { randomUUID } from "node:crypto";
import {
  type AccountProfile,
  NEW_PROSPECTS_DAILY,
  PROSPECT_DAILY_MESSAGES,
} from "@yacayo/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openAccountStore } from "./accounts/store.js";

const profile: AccountProfile = {
  name: "Ana",
  clinic: "Nutri Ana",
  priceMinor: 65_000,
  depositMinor: 20_000,
  clabe: "002010077777777771",
  holder: "Ana López",
};

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("account store against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-10T15:00:00Z");
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`accounts_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("crea el prospecto y lo frena al pasar el tope diario", async () => {
    const accounts = await openAccountStore(db, "live");
    expect(await accounts.touch("p1", "5215511112222", now)).toBe("ok");
    for (let i = 1; i < PROSPECT_DAILY_MESSAGES; i++)
      await accounts.touch("p1", "5215511112222", now);
    expect(await accounts.touch("p1", "5215511112222", now)).toBe("limit");
    // Al día siguiente vuelve a contar desde cero.
    const tomorrow = new Date(now.getTime() + 86_400_000);
    expect(await accounts.touch("p1", "5215511112222", tomorrow)).toBe("ok");
    expect((await accounts.get("p1"))?.status).toBe("prospecto");
  });

  it("el alta es de un solo uso, vence y separa modos", async () => {
    const accounts = await openAccountStore(db, "live");
    const preview = await openAccountStore(db, "preview");
    await accounts.touch("p2", "5215522223333", now);
    await accounts.startSignup(
      "p2",
      "h".repeat(64),
      new Date(now.getTime() + 60_000),
    );
    expect(
      await preview.completeSignup(
        "h".repeat(64),
        profile,
        "c00000000000000000001",
        now,
      ),
    ).toBe("expired");
    const later = new Date(now.getTime() + 120_000);
    expect(
      await accounts.completeSignup(
        "h".repeat(64),
        profile,
        "c00000000000000000001",
        later,
      ),
    ).toBe("expired");
    await accounts.startSignup(
      "p2",
      "k".repeat(64),
      new Date(now.getTime() + 60_000),
    );
    const done = await accounts.completeSignup(
      "k".repeat(64),
      profile,
      "c00000000000000000002",
      now,
    );
    expect(done).toMatchObject({
      operatorId: "p2",
      status: "activa",
      businessId: "c00000000000000000002",
      channel: "en-corto",
      bank: { status: "por-registrar" },
    });
    expect(
      await accounts.completeSignup(
        "k".repeat(64),
        profile,
        "c00000000000000000003",
        now,
      ),
    ).toBe("expired");
    expect((await accounts.active()).map((a) => a.operatorId)).toContain("p2");
    expect((await accounts.pendingBanks()).map((a) => a.operatorId)).toContain(
      "p2",
    );
    // Una cuenta activa ya no tiene tope de mensajes.
    expect(await accounts.touch("p2", "5215522223333", now)).toBe("ok");
  });

  it("tope global de prospectos nuevos por día", async () => {
    const accounts = await openAccountStore(db, "preview");
    const day = new Date("2026-12-11T10:00:00Z");
    await db
      .collection<{ _id: string; count: number }>("accounts_daily")
      .insertOne({ _id: "preview:2026-12-11", count: NEW_PROSPECTS_DAILY });
    expect(await accounts.touch("nuevo", "5215533334444", day)).toBe("limit");
    expect(await accounts.get("nuevo")).toBeNull();
  });
});
