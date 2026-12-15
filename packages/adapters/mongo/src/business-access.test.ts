import { randomUUID } from "node:crypto";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openBusinessAuthStore } from "./business-access/store.js";

// Ya no hay sesiones web ni enlaces de «Entrar» (D19): el almacén solo trae el
// tope de Entrar con Google y nunca toca `business_auth_requests`.
describe("business auth store", () => {
  it("requires a scope and only opens business_exchange_limits", async () => {
    const used: string[] = [];
    const db = {
      collection: (name: string) => {
        used.push(name);
        return { createIndex: vi.fn(async () => "ok") };
      },
    } as unknown as Db;
    await expect(openBusinessAuthStore(db, "", "live")).rejects.toThrow(
      "Invalid business auth scope",
    );
    const store = await openBusinessAuthStore(db, "a", "live");
    expect(Object.keys(store)).toEqual(["reserveExchange"]);
    expect([...new Set(used)]).toEqual(["business_exchange_limits"]);
  });

  it("propagates index failures", async () => {
    const failure = new Error("not authorized");
    const db = {
      collection: () => ({ createIndex: vi.fn().mockRejectedValue(failure) }),
    } as unknown as Db;
    await expect(openBusinessAuthStore(db, "a", "live")).rejects.toBe(failure);
  });
});

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("business auth against shared Mongo", () => {
  let client: MongoClient;
  let db: Db;
  beforeAll(async () => {
    client = new MongoClient(uri as string, {
      serverSelectionTimeoutMS: 2_000,
      retryWrites: false,
    });
    await client.connect();
    db = client.db(`auth_store_test_${randomUUID().replaceAll("-", "")}`);
  });
  afterAll(async () => {
    if (db) await db.dropDatabase();
    await client?.close();
  });

  it("never creates business_auth_requests", async () => {
    await openBusinessAuthStore(db, "a", "live");
    const names = (await db.listCollections().toArray()).map((c) => c.name);
    expect(names).toContain("business_exchange_limits");
    expect(names).not.toContain("business_auth_requests");
  });
});
