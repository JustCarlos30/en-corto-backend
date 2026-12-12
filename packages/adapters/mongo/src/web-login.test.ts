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

  it("a link starts once, before expiry, and completes once with state + binding", async () => {
    const store = await open();
    const other = await open("other-platform");
    await store.issueLink(
      { tokenHash: "t1", operatorId: "op-1", expiresAt },
      now,
    );
    expect(
      await other.startLogin({ tokenHash: "t1", ...pending("s0") }, now),
    ).toBeNull();
    expect(
      await store.startLogin({ tokenHash: "t1", ...pending("s1") }, expiresAt),
    ).toBeNull();
    const [a, b] = await Promise.all([
      store.startLogin({ tokenHash: "t1", ...pending("s1") }, now),
      store.startLogin({ tokenHash: "t1", ...pending("s2") }, now),
    ]);
    expect([a, b].filter(Boolean)).toEqual([{ operatorId: "op-1" }]);
    const state = a ? "s1" : "s2";
    expect(await store.completeLogin(state, "wrong", now)).toBeNull();
    expect(
      await other.completeLogin(state, `binding-${state}`, now),
    ).toBeNull();
    expect(await store.completeLogin(state, `binding-${state}`, now)).toEqual({
      operatorId: "op-1",
      nonceHash: `nonce-${state}`,
      verifier: `verifier-${state}`,
    });
    expect(
      await store.completeLogin(state, `binding-${state}`, now),
    ).toBeNull();
    const doc = await db
      .collection("web_login_requests")
      .findOne({ stateHash: state });
    expect(doc?.verifier).toBeUndefined();
    expect(doc?.nonceHash).toBeUndefined();
    expect(doc?.purgeAt).toBeInstanceOf(Date);
  });

  it("a plain login has no operator and expires", async () => {
    const store = await open();
    expect(await store.startLogin(pending("plain"), now)).toEqual({});
    expect(
      await store.completeLogin("plain", "binding-plain", expiresAt),
    ).toBeNull();
    expect(await store.startLogin(pending("plain2"), now)).toEqual({});
    expect(await store.completeLogin("plain2", "binding-plain2", now)).toEqual({
      nonceHash: "nonce-plain2",
      verifier: "verifier-plain2",
    });
  });

  it("links a Google identity only after the shown prompt is accepted", async () => {
    const store = await open();
    const identity = {
      operatorId: "op-a",
      sub: "sub-a",
      email: "a***@gmail.com",
      code: "0427",
      expiresAt,
    };
    expect(await store.propose(identity, now)).toBe("pending");
    // Sin la confirmación enviada no se acepta nada.
    expect(await store.answer("op-a", true, now)).toBe("none");
    expect(await store.activeOperator("sub-a")).toBeNull();
    const prompt = await store.claimPrompt(now);
    expect(prompt).toMatchObject({
      operatorId: "op-a",
      email: "a***@gmail.com",
      code: "0427",
    });
    expect(await store.claimPrompt(now)).toBeNull();
    expect(await store.answer("someone-else", true, now)).toBe("none");
    expect(await store.answer("op-a", true, now)).toEqual({
      status: "active",
      email: "a***@gmail.com",
    });
    expect(await store.activeOperator("sub-a")).toBe("op-a");
    expect(await store.active("op-a")).toMatchObject({
      email: "a***@gmail.com",
    });
    expect(await store.answer("op-a", true, now)).toBe("none");
    // Ya es suya: no hace falta otra confirmación.
    expect(await store.propose(identity, now)).toBe("linked");
    // Otra operadora no puede tomarla.
    expect(await store.propose({ ...identity, operatorId: "op-b" }, now)).toBe(
      "taken",
    );
    const stored = await db
      .collection("web_identities")
      .findOne({ sub: "sub-a", status: "active" });
    expect(Object.keys(stored ?? {}).sort()).toEqual(
      [
        "_id",
        "businessId",
        "code",
        "confirmedAt",
        "createdAt",
        "email",
        "mode",
        "operatorId",
        "promptClaimedAt",
        "status",
        "sub",
        "updatedAt",
      ].sort(),
    );
  });

  it("rejects with No, expires, supersedes and replaces the previous identity", async () => {
    const store = await open("replace");
    const base = {
      operatorId: "op-r",
      email: "r***@gmail.com",
      code: "1111",
      expiresAt,
    };
    await store.propose({ ...base, sub: "sub-r1" }, now);
    await store.claimPrompt(now);
    expect(await store.answer("op-r", false, now)).toEqual({
      status: "rejected",
      email: "r***@gmail.com",
    });
    expect(await store.activeOperator("sub-r1")).toBeNull();
    // Vencida.
    await store.propose({ ...base, sub: "sub-r1" }, now);
    await store.claimPrompt(now);
    expect(await store.answer("op-r", true, expiresAt)).toBe("none");
    // La última pendiente reemplaza a la anterior.
    await store.propose({ ...base, sub: "sub-r1" }, now);
    await store.propose({ ...base, sub: "sub-r2" }, now);
    const latest = await store.claimPrompt(now);
    expect(latest?.email).toBe("r***@gmail.com");
    expect(await store.claimPrompt(now)).toBeNull();
    // Con el botón de esa confirmación (el reloj fijo deja vigente la anterior).
    expect(await store.answer("op-r", true, now, latest?.id)).toMatchObject({
      status: "active",
    });
    expect(await store.activeOperator("sub-r2")).toBe("op-r");
    expect(await store.activeOperator("sub-r1")).toBeNull();
    // Una nueva identidad confirmada reemplaza a la activa.
    await store.propose({ ...base, sub: "sub-r3" }, now);
    const third = await store.claimPrompt(now);
    await store.answer("op-r", true, now, third?.id);
    expect(await store.activeOperator("sub-r3")).toBe("op-r");
    expect(await store.activeOperator("sub-r2")).toBeNull();
    expect(
      await db
        .collection("web_identities")
        .countDocuments({ businessId: "replace", status: "active" }),
    ).toBe(1);
    // Desvincular.
    expect(await store.unlink("op-r", now)).toBe("r***@gmail.com");
    expect(await store.unlink("op-r", now)).toBeNull();
    expect(await store.activeOperator("sub-r3")).toBeNull();
    const revoked = await db
      .collection("web_identities")
      .findOne({ businessId: "replace", sub: "sub-r3" });
    expect(revoked?.status).toBe("revoked");
    expect(revoked?.purgeAt).toBeInstanceOf(Date);
  });

  it("two operators racing for the same identity: only one wins", async () => {
    const store = await open("race");
    for (const operatorId of ["op-1", "op-2"])
      await store.propose(
        {
          operatorId,
          sub: "shared",
          email: "s***@gmail.com",
          code: "2222",
          expiresAt,
        },
        now,
      );
    await store.claimPrompt(now);
    await store.claimPrompt(now);
    const results = await Promise.all([
      store.answer("op-1", true, now),
      store.answer("op-2", true, now),
    ]);
    expect(results.filter((r) => r === "taken")).toHaveLength(1);
    expect(
      await db.collection("web_identities").countDocuments({
        businessId: "race",
        sub: "shared",
        status: "active",
      }),
    ).toBe(1);
  });

  it("only the latest Vincular Google link starts; an earlier one is dead", async () => {
    const store = await open("links");
    await store.issueLink(
      { tokenHash: "old", operatorId: "op-l", expiresAt },
      now,
    );
    await store.issueLink(
      { tokenHash: "other-op", operatorId: "op-m", expiresAt },
      later(1_000),
    );
    await store.issueLink(
      { tokenHash: "new", operatorId: "op-l", expiresAt },
      later(1_000),
    );
    expect(
      await store.startLogin(
        { tokenHash: "old", ...pending("l-old") },
        later(2_000),
      ),
    ).toBeNull();
    // Otra operadora no se ve afectada.
    expect(
      await store.startLogin(
        { tokenHash: "other-op", ...pending("l-m") },
        later(2_000),
      ),
    ).toEqual({ operatorId: "op-m" });
    expect(
      await store.startLogin(
        { tokenHash: "new", ...pending("l-new") },
        later(2_000),
      ),
    ).toEqual({ operatorId: "op-l" });
    expect(
      await store.startLogin({ tokenHash: "missing", ...pending("l-x") }, now),
    ).toBeNull();
  });

  it("a Sí bound to a superseded prompt never activates the newer (intruder) one", async () => {
    const store = await open("bound");
    const base = { operatorId: "op-b", code: "1234", expiresAt };
    // La suya, enviada.
    await store.propose(
      { ...base, sub: "sub-ana", email: "a***@gmail.com" },
      now,
    );
    const hers = await store.claimPrompt(now);
    // La del intruso se cuela después y también se envía.
    await store.propose(
      { ...base, sub: "sub-intruso", email: "a***@gmail.com", code: "9876" },
      later(1_000),
    );
    const theirs = await store.claimPrompt(later(1_000));
    expect(theirs?.code).toBe("9876");
    expect(hers?.id).not.toBe(theirs?.id);
    // Toca Sí en el PRIMER mensaje.
    expect(await store.answer("op-b", true, later(2_000), hers?.id)).toBe(
      "stale",
    );
    expect(await store.activeOperator("sub-intruso")).toBeNull();
    expect(await store.activeOperator("sub-ana")).toBeNull();
    expect(await store.answer("op-b", true, later(2_000), theirs?.id)).toBe(
      "none",
    );
    const doc = await db
      .collection("web_identities")
      .findOne({ businessId: "bound", sub: "sub-intruso" });
    expect(doc?.status).toBe("rejected");
  });

  it("a typed Sí vincular with two prompts in the window is ambiguous; a typed No still works", async () => {
    const store = await open("typed");
    const base = { operatorId: "op-t", email: "t***@gmail.com", expiresAt };
    await store.propose({ ...base, sub: "t1", code: "1111" }, now);
    await store.claimPrompt(now);
    await store.propose({ ...base, sub: "t2", code: "2222" }, now);
    await store.claimPrompt(now);
    expect(await store.answer("op-t", true, now)).toBe("stale");
    expect(await store.activeOperator("t2")).toBeNull();
    await store.propose({ ...base, sub: "t3", code: "3333" }, now);
    await store.claimPrompt(now);
    expect(await store.answer("op-t", false, now)).toEqual({
      status: "rejected",
      email: "t***@gmail.com",
    });
    // Pasada la vigencia de las anteriores, un Sí escrito vuelve a valer.
    const after = later(600_001);
    await store.propose(
      { ...base, sub: "t4", code: "4444", expiresAt: later(1_200_000) },
      after,
    );
    await store.claimPrompt(after);
    expect(await store.answer("op-t", true, after)).toMatchObject({
      status: "active",
    });
  });
});
