import { randomUUID } from "node:crypto";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openConnectionStore } from "./connections/store.js";

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("connection store against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-09T15:00:00Z");
  const expiresAt = new Date(now.getTime() + 600_000);
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`connections_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("a link starts once and completes once, only with state + binding", async () => {
    const store = await openConnectionStore(db, {
      businessId: "b",
      mode: "live",
    });
    const other = await openConnectionStore(db, {
      businessId: "b2",
      mode: "live",
    });
    await store.issue(
      {
        tokenHash: "t1",
        operatorId: "op",
        provider: "google-calendar",
        expiresAt,
      },
      now,
    );
    const pending = { stateHash: "s1", bindingHash: "k1", verifier: "v1" };
    expect(await other.start("t1", "op", pending, now)).toBeNull();
    expect(await store.start("t1", "op2", pending, now)).toBeNull();
    const [a, b] = await Promise.all([
      store.start("t1", "op", pending, now),
      store.start("t1", "op", pending, now),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await store.complete("s1", "wrong", now)).toBeNull();
    expect(await store.complete("s1", "k1", expiresAt)).toBeNull();
    expect(await store.complete("s1", "k1", now)).toEqual({
      operatorId: "op",
      provider: "google-calendar",
      verifier: "v1",
    });
    expect(await store.complete("s1", "k1", now)).toBeNull();
    const doc = await db.collection("oauth_requests").findOne({});
    expect(doc?.verifier).toBeUndefined();
    expect(doc?.purgeAt).toBeInstanceOf(Date);
  });

  it("stores one connection per tenant, never lists the token and wipes it on close", async () => {
    const store = await openConnectionStore(db, {
      businessId: "c",
      mode: "live",
    });
    const other = await openConnectionStore(db, {
      businessId: "c2",
      mode: "live",
    });
    await store.save({
      provider: "google-calendar",
      account: "agenda@e.example",
      scopes: ["calendar.readonly"],
      status: "active",
      connectedBy: "op",
      connectedAt: now.toISOString(),
      refreshToken: { ciphertext: "sealed", key: "k" },
    });
    expect(await other.get("google-calendar")).toBeNull();
    expect((await store.get("google-calendar"))?.refreshToken).toEqual({
      ciphertext: "sealed",
      key: "k",
    });
    expect(JSON.stringify(await store.list())).not.toContain("sealed");
    await store.rotate("google-calendar", { ciphertext: "sealed2", key: "k" });
    expect((await store.get("google-calendar"))?.refreshToken?.ciphertext).toBe(
      "sealed2",
    );
    expect(await store.close("google-calendar", "revoked", "op", now)).toBe(
      true,
    );
    expect(await store.close("google-calendar", "revoked", "op", now)).toBe(
      false,
    );
    const closed = await store.get("google-calendar");
    expect(closed?.status).toBe("revoked");
    expect(closed?.refreshToken).toBeUndefined();
  });

  it("the panel only marks a close; the worker sees it and close clears it", async () => {
    const store = await openConnectionStore(db, {
      businessId: "d",
      mode: "live",
    });
    const other = await openConnectionStore(db, {
      businessId: "d2",
      mode: "live",
    });
    expect(await store.requestClose("google-calendar", "op", now)).toBe(false);
    await store.save({
      provider: "google-calendar",
      account: "agenda@e.example",
      scopes: ["calendar.readonly"],
      status: "active",
      connectedBy: "op",
      connectedAt: now.toISOString(),
      refreshToken: { ciphertext: "sealed", key: "k" },
    });
    expect(await store.requestClose("google-calendar", "op", now)).toBe(true);
    expect(await other.pendingClose()).toEqual([]);
    expect(await store.pendingClose()).toEqual([
      { provider: "google-calendar", by: "op" },
    ]);
    const [listed] = await store.list();
    expect(listed?.closing).toBe(true);
    expect((await store.get("google-calendar"))?.refreshToken).toBeDefined();
    await store.close("google-calendar", "revoked", "op", now);
    expect(await store.pendingClose()).toEqual([]);
    expect((await store.list())[0]?.closing).toBeUndefined();
  });

  it("records when the provider did not confirm the revocation; reconnecting clears it", async () => {
    const store = await openConnectionStore(db, {
      businessId: "e",
      mode: "live",
    });
    const save = () =>
      store.save({
        provider: "google-calendar",
        account: "agenda@e.example",
        scopes: ["calendar.readonly"],
        status: "active",
        connectedBy: "op",
        connectedAt: now.toISOString(),
        refreshToken: { ciphertext: "sealed", key: "k" },
      });
    await save();
    await store.close("google-calendar", "revoked", "op", now, {
      revokeConfirmed: false,
    });
    const [closed] = await store.list();
    expect(closed?.status).toBe("revoked");
    expect(closed?.revokeUnconfirmed).toBe(true);
    await save();
    expect((await store.list())[0]?.revokeUnconfirmed).toBeUndefined();
    await store.close("google-calendar", "revoked", "op", now, {
      revokeConfirmed: true,
    });
    expect((await store.list())[0]?.revokeUnconfirmed).toBeUndefined();
  });
});
