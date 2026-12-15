import { randomUUID } from "node:crypto";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openWebLoginStore } from "./web-login/store.js";

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("web login store against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-11T15:00:00Z");
  const later = (ms: number) => new Date(now.getTime() + ms);
  const expiresAt = later(600_000);
  const pending = (state: string) => ({
    stateHash: state,
    bindingHash: `binding-${state}`,
    nonceHash: `nonce-${state}`,
    verifier: `verifier-${state}`,
    expiresAt,
  });
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`web_login_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });
  const open = (businessId = "platform") =>
    openWebLoginStore(db, { businessId, mode: "live" });

  it("a login completes once, with state + binding, in its own scope", async () => {
    const store = await open();
    const other = await open("other-platform");
    await store.startLogin(pending("s1"), now);
    expect(await store.completeLogin("s1", "wrong", now)).toBeNull();
    expect(await other.completeLogin("s1", "binding-s1", now)).toBeNull();
    const [a, b] = await Promise.all([
      store.completeLogin("s1", "binding-s1", now),
      store.completeLogin("s1", "binding-s1", now),
    ]);
    expect([a, b].filter(Boolean)).toEqual([
      { nonceHash: "nonce-s1", verifier: "verifier-s1", client: "dashboard" },
    ]);
    const doc = await db
      .collection("web_login_requests")
      .findOne({ stateHash: "s1" });
    expect(doc?.verifier).toBeUndefined();
    expect(doc?.nonceHash).toBeUndefined();
    expect(doc?.purgeAt).toBeInstanceOf(Date);
  });

  it("a login expires", async () => {
    const store = await open();
    await store.startLogin(pending("plain"), now);
    expect(
      await store.completeLogin("plain", "binding-plain", expiresAt),
    ).toBeNull();
  });

  it("only an active identity has an operator; one active per sub and per operator", async () => {
    const store = await open("identities");
    const identities = db.collection("web_identities");
    const doc = (sub: string, operatorId: string, status: string) => ({
      _id: randomUUID() as unknown as never,
      businessId: "identities",
      mode: "live",
      sub,
      operatorId,
      email: "a***@gmail.com",
      status,
      createdAt: now,
      updatedAt: now,
    });
    await identities.insertMany([
      doc("sub-a", "op-a", "active"),
      doc("sub-p", "op-p", "pending"),
      doc("sub-r", "op-r", "revoked"),
    ]);
    expect(await store.activeOperator("sub-a")).toBe("op-a");
    expect(await store.activeOperator("sub-p")).toBeNull();
    expect(await store.activeOperator("sub-r")).toBeNull();
    expect(await store.activeOperator("missing")).toBeNull();
    // Otro consultorio no ve la identidad.
    expect(await (await open("elsewhere")).activeOperator("sub-a")).toBeNull();
    await expect(
      identities.insertOne(doc("sub-a", "op-b", "active")),
    ).rejects.toThrow();
    await expect(
      identities.insertOne(doc("sub-b", "op-a", "active")),
    ).rejects.toThrow();
  });

  it("an app login keeps its client and challenge for the callback (D19)", async () => {
    const store = await open();
    const challenge = "c".repeat(43);
    await store.startLogin(
      { ...pending("app"), client: "app", clientChallenge: challenge },
      now,
    );
    expect(await store.completeLogin("app", "binding-app", now)).toEqual({
      nonceHash: "nonce-app",
      verifier: "verifier-app",
      client: "app",
      clientChallenge: challenge,
    });
  });

  it("link creates one active identity per sub and per operator (D19)", async () => {
    const store = await open("links");
    const at = { sub: "sub-l", email: "a***@example.com", operatorId: "op-l" };
    expect(await store.link(at, now)).toBe("linked");
    expect(await store.activeOperator("sub-l")).toBe("op-l");
    expect(await store.link({ ...at, operatorId: "op-other" }, now)).toBe(
      "taken",
    );
    expect(await store.link({ ...at, sub: "sub-other" }, now)).toBe("taken");
    const doc = await db
      .collection("web_identities")
      .findOne({ businessId: "links", sub: "sub-l" });
    expect(doc).toMatchObject({ status: "active", email: "a***@example.com" });
  });

  it("an exchange code is taken once, before it expires, only with the matching challenge (D19)", async () => {
    const store = await open("exchanges");
    const other = await open("elsewhere-x");
    const base = {
      operatorId: "op-x",
      identity: "sub-x",
      scope: "operator" as const,
      expiresAt: later(60_000),
    };
    await store.issueExchange({ ...base, codeHash: "h-web" }, now);
    await store.issueExchange(
      { ...base, codeHash: "h-app", clientChallenge: "chal" },
      now,
    );
    await store.issueExchange({ ...base, codeHash: "h-old" }, now);
    expect(await other.takeExchange("h-web", undefined, now)).toBeNull();
    // Sin reto guardado no se acepta verificador.
    expect(await store.takeExchange("h-web", "chal", now)).toBeNull();
    const [a, b] = await Promise.all([
      store.takeExchange("h-web", undefined, now),
      store.takeExchange("h-web", undefined, now),
    ]);
    expect([a, b].filter(Boolean)).toEqual([
      { operatorId: "op-x", identity: "sub-x", scope: "operator" },
    ]);
    expect(await store.takeExchange("h-app", undefined, now)).toBeNull();
    expect(await store.takeExchange("h-app", "otro", now)).toBeNull();
    expect(await store.takeExchange("h-app", "chal", now)).toMatchObject({
      operatorId: "op-x",
    });
    expect(
      await store.takeExchange("h-old", undefined, later(60_000)),
    ).toBeNull();
    const doc = await db
      .collection("web_login_requests")
      .findOne({ businessId: "exchanges", codeHash: "h-web" });
    expect(doc).toMatchObject({ kind: "exchange", status: "done" });
    expect(doc?.purgeAt).toBeInstanceOf(Date);
  });
});
