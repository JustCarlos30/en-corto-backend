import { createHash, randomUUID } from "node:crypto";
import { BUSINESS_SESSION_MS, LOGIN_LINK_MS } from "@encorto/application";
import { type Db, MongoClient, MongoServerError } from "mongodb";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { openBusinessAuthStore } from "./business-access/store.js";

// Keep TTL fixtures near the actual clock, aligned to a future UTC minute.
const now = new Date((Math.floor(Date.now() / 60_000) + 2) * 60_000);
const later = (ms: number) => new Date(now.getTime() + ms);
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

describe("business auth driver failures", () => {
  it("propagates index and uncertain write failures without retrying or requeueing", async () => {
    const collection = {
      createIndex: vi.fn(),
      insertOne: vi.fn(),
      findOneAndUpdate: vi.fn(),
      updateOne: vi.fn(),
    };
    const db = { collection: () => collection } as unknown as Db;
    const failure = new Error("uncertain write");
    collection.createIndex.mockRejectedValueOnce(failure);
    await expect(openBusinessAuthStore(db, "a", "live")).rejects.toBe(failure);
    const store = await openBusinessAuthStore(db, "a", "live");
    collection.insertOne.mockRejectedValueOnce(failure);
    await expect(store.queueLogin("op", "message", now)).rejects.toBe(failure);
    expect(collection.insertOne).toHaveBeenCalledTimes(1);
    collection.insertOne.mockRejectedValueOnce(
      new MongoServerError({ code: 11000, message: "duplicate" }),
    );
    expect(await store.queueLogin("op", "message", now)).toBe("ignored");
    collection.findOneAndUpdate.mockRejectedValueOnce(failure);
    await expect(store.claimLogin(now)).rejects.toBe(failure);
    expect(collection.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(collection.updateOne).not.toHaveBeenCalled();
  });
});

// Run against an actual Mongo to verify unique indexes and concurrent CAS, not a fake lock.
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

  beforeEach(async () => {
    await db.collection("business_auth_requests").deleteMany({});
  });

  afterAll(async () => {
    if (db) await db.dropDatabase();
    await client?.close();
  });

  async function issued(
    businessId = "a",
    mode: "preview" | "live" = "live",
    operatorId = "operator-a",
    key = "message-a",
  ) {
    const store = await openBusinessAuthStore(db, businessId, mode);
    expect(await store.queueLogin(operatorId, key, now)).toBe("queued");
    const request = await store.claimLogin(now);
    expect(request).toEqual({ requestId: expect.any(String), operatorId });
    const linkHash = digest(`${businessId}/${mode}/${key}`);
    expect(
      await store.issueLink(
        request?.requestId as string,
        linkHash,
        now,
        later(LOGIN_LINK_MS),
      ),
    ).toBe(true);
    return { store, linkHash, requestId: request?.requestId as string };
  }

  it("timestamps only successful lifecycle transitions, using Mongo's clock for revoke", async () => {
    const store = await openBusinessAuthStore(db, "a", "live");
    const collection = db.collection("business_auth_requests");
    const snapshot = () =>
      collection.findOne({ businessId: "a", mode: "live" });
    await store.queueLogin("op", "message", now);
    const queued = await snapshot();
    expect(queued).toMatchObject({
      status: "queued",
      createdAt: now,
      updatedAt: now,
    });
    expect(queued?.revokedAt).toBeUndefined();
    expect(await store.queueLogin("op", "message", later(500))).toBe("ignored");
    expect(await store.queueLogin("op", "another-message", later(500))).toBe(
      "ignored",
    );
    expect(await snapshot()).toEqual(queued);

    const request = await store.claimLogin(later(1_000));
    const processing = await snapshot();
    expect(processing).toMatchObject({
      status: "processing",
      createdAt: now,
      claimedAt: later(1_000),
      updatedAt: later(1_000),
    });
    expect(await store.claimLogin(later(2_000))).toBeNull();
    expect(await snapshot()).toEqual(processing);

    const requestId = request?.requestId as string;
    const linkHash = digest("timestamp-link");
    const linkExpiry = later(LOGIN_LINK_MS);
    expect(
      await store.issueLink(requestId, linkHash, later(3_000), linkExpiry),
    ).toBe(true);
    const issued = await snapshot();
    expect(issued).toMatchObject({
      status: "issued",
      createdAt: now,
      updatedAt: later(3_000),
    });
    expect(
      await store.issueLink(requestId, linkHash, later(4_000), linkExpiry),
    ).toBe(false);
    expect(await snapshot()).toEqual(issued);

    const sessionHash = digest("timestamp-session");
    const sessionExpiry = later(BUSINESS_SESSION_MS);
    expect(
      await store.exchangeLink(
        linkHash,
        sessionHash,
        later(5_000),
        sessionExpiry,
      ),
    ).toEqual({ operatorId: "op" });
    const active = await snapshot();
    expect(active).toMatchObject({
      status: "active",
      authenticatedAt: later(5_000),
      grantId: expect.any(String),
      createdAt: now,
      updatedAt: later(5_000),
    });
    expect(
      await store.exchangeLink(
        linkHash,
        digest("retry-session"),
        later(6_000),
        sessionExpiry,
      ),
    ).toBeNull();
    expect(await store.session(sessionHash, later(7_000))).toEqual({
      operatorId: "op",
    });
    expect(await store.session(digest("missing"), later(8_000))).toBeNull();
    await store.revoke(digest("missing"));
    expect(await snapshot()).toEqual(active);

    const beforeRevoke = (await db.command({ hello: 1 })).localTime as Date;
    await store.revoke(sessionHash);
    const afterRevoke = (await db.command({ hello: 1 })).localTime as Date;
    const revoked = await snapshot();
    expect(revoked).toMatchObject({ status: "revoked", createdAt: now });
    for (const field of ["updatedAt", "revokedAt"]) {
      expect(revoked?.[field]).toBeInstanceOf(Date);
      expect(revoked?.[field].getTime()).toBeGreaterThanOrEqual(
        beforeRevoke.getTime(),
      );
      expect(revoked?.[field].getTime()).toBeLessThanOrEqual(
        afterRevoke.getTime(),
      );
    }
    expect(revoked?.updatedAt).not.toEqual(active?.updatedAt);
    expect(revoked?.sessionHash).toBeUndefined();
    await store.revoke(sessionHash);
    expect(await store.session(sessionHash, later(9_000))).toBeNull();
    expect(await snapshot()).toEqual(revoked);
  });

  it("accepts legacy documents without updatedAt at every lifecycle stage", async () => {
    const store = await openBusinessAuthStore(db, "a", "live");
    const collection = db.collection("business_auth_requests");
    const snapshot = () =>
      collection.findOne({ businessId: "a", mode: "live" });
    async function makeLegacy() {
      const before = await snapshot();
      if (!before) throw new Error("Missing legacy fixture");
      await collection.updateOne(
        { _id: before._id },
        { $unset: { updatedAt: "" } },
      );
      const legacy = await snapshot();
      expect(legacy?.updatedAt).toBeUndefined();
      return legacy;
    }

    await store.queueLogin("op", "legacy-message", now);
    await makeLegacy();
    // Opening an existing store performs no backfill or destructive migration.
    await openBusinessAuthStore(db, "a", "live");
    expect((await snapshot())?.updatedAt).toBeUndefined();
    const request = await store.claimLogin(later(1_000));
    expect(request?.operatorId).toBe("op");
    expect((await snapshot())?.updatedAt).toEqual(later(1_000));

    await makeLegacy();
    const linkHash = digest("legacy-link");
    expect(
      await store.issueLink(
        request?.requestId as string,
        linkHash,
        later(2_000),
        later(LOGIN_LINK_MS),
      ),
    ).toBe(true);
    expect((await snapshot())?.updatedAt).toEqual(later(2_000));

    await makeLegacy();
    const sessionHash = digest("legacy-session");
    expect(
      await store.exchangeLink(
        linkHash,
        sessionHash,
        later(3_000),
        later(BUSINESS_SESSION_MS),
      ),
    ).toEqual({ operatorId: "op" });
    expect((await snapshot())?.updatedAt).toEqual(later(3_000));

    const legacyActive = await makeLegacy();
    expect(await store.session(sessionHash, later(4_000))).toEqual({
      operatorId: "op",
    });
    expect(await snapshot()).toEqual(legacyActive);
    await store.revoke(sessionHash);
    const revoked = await snapshot();
    expect(revoked).toMatchObject({ status: "revoked", createdAt: now });
    expect(revoked?.updatedAt).toBeInstanceOf(Date);
    expect(revoked?.revokedAt).toBeInstanceOf(Date);
  });

  it("reserves one request per operator/UTC minute atomically across store instances", async () => {
    const stores = await Promise.all(
      Array.from({ length: 8 }, () => openBusinessAuthStore(db, "a", "live")),
    );
    const results = await Promise.all(
      stores.map((store, i) => store.queueLogin("operator-a", `msg-${i}`, now)),
    );
    expect(results.filter((result) => result === "queued")).toHaveLength(1);
    expect(await db.collection("business_auth_requests").countDocuments()).toBe(
      1,
    );
    const store = stores[0];
    expect(
      await store?.queueLogin("operator-a", "next-minute", later(60_000)),
    ).toBe("queued");
    expect(await store?.queueLogin("operator-b", "other-operator", now)).toBe(
      "queued",
    );
  });

  it("deduplicates message keys across operators/minutes while isolating business and mode", async () => {
    const a = await openBusinessAuthStore(db, "a", "live");
    expect(await a.queueLogin("op-a", "same-message", now)).toBe("queued");
    expect(await a.queueLogin("op-b", "same-message", later(60_000))).toBe(
      "ignored",
    );
    for (const [businessId, mode] of [
      ["b", "live"],
      ["a", "preview"],
    ] as const) {
      const other = await openBusinessAuthStore(db, businessId, mode);
      expect(await other.queueLogin("op-a", "same-message", now)).toBe(
        "queued",
      );
    }
    expect(await db.collection("business_auth_requests").countDocuments()).toBe(
      3,
    );
  });

  it("claims exactly once and leaves uncertain processing work unclaimable forever", async () => {
    const store = await openBusinessAuthStore(db, "a", "live");
    await store.queueLogin("op", "message", now);
    const claims = await Promise.all(
      Array.from({ length: 12 }, () => store.claimLogin(now)),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await store.claimLogin(later(300_000))).toBeNull();
    const requestId = claims.find((claim) => claim !== null)
      ?.requestId as string;
    expect(
      await store.issueLink(
        requestId,
        digest("link"),
        later(300_000),
        later(900_000),
      ),
    ).toBe(false);
    expect(await store.claimLogin(later(3_600_000))).toBeNull();
  });

  it("rejects stale or future queued work explicitly before TTL cleanup", async () => {
    const store = await openBusinessAuthStore(db, "a", "live");
    await store.queueLogin("op-old", "old", later(-300_000));
    await store.queueLogin("op-future", "future", later(1));
    expect(await store.claimLogin(now)).toBeNull();
    expect(await db.collection("business_auth_requests").countDocuments()).toBe(
      2,
    );
  });

  it("allows just one exchange under contention, removes the link and revokes idempotently", async () => {
    const { store, linkHash, requestId } = await issued();
    expect(
      await store.issueLink(
        requestId,
        digest("replacement"),
        now,
        later(LOGIN_LINK_MS),
      ),
    ).toBe(false);
    const sessions = Array.from({ length: 16 }, (_, i) =>
      digest(`session-${i}`),
    );
    const exchanges = await Promise.all(
      sessions.map((hash) =>
        store.exchangeLink(linkHash, hash, now, later(BUSINESS_SESSION_MS)),
      ),
    );
    expect(exchanges.filter(Boolean)).toEqual([{ operatorId: "operator-a" }]);
    const hash = sessions[exchanges.findIndex(Boolean)] as string;
    expect(await store.session(hash, now)).toEqual({
      operatorId: "operator-a",
    });
    expect(await store.session(linkHash, now)).toBeNull();
    expect(
      await store.exchangeLink(
        linkHash,
        digest("replay"),
        now,
        later(BUSINESS_SESSION_MS),
      ),
    ).toBeNull();
    const persisted = await db.collection("business_auth_requests").findOne({});
    expect(persisted?.linkHash).toBeUndefined();
    expect(persisted?.messageKey).toBe(digest("message-a"));
    expect(persisted?.purgeAt.getTime()).toBeGreaterThan(
      later(BUSINESS_SESSION_MS).getTime(),
    );
    await store.revoke(hash);
    await store.revoke(hash);
    expect(await store.session(hash, now)).toBeNull();
    expect(
      await db
        .collection("business_auth_requests")
        .findOne({ status: "revoked" }),
    ).not.toBeNull();
  });

  it("enforces expiry at the exact boundary even while documents still exist", async () => {
    const { store, linkHash } = await issued();
    expect(
      await store.exchangeLink(
        linkHash,
        digest("session"),
        later(LOGIN_LINK_MS),
        later(LOGIN_LINK_MS + BUSINESS_SESSION_MS),
      ),
    ).toBeNull();
    const fresh = await issued("b");
    const sessionHash = digest("session-b");
    expect(
      await fresh.store.exchangeLink(
        fresh.linkHash,
        sessionHash,
        now,
        later(BUSINESS_SESSION_MS),
      ),
    ).not.toBeNull();
    expect(
      await fresh.store.session(sessionHash, later(BUSINESS_SESSION_MS - 1)),
    ).not.toBeNull();
    expect(
      await fresh.store.session(sessionHash, later(BUSINESS_SESSION_MS)),
    ).toBeNull();
    expect(await db.collection("business_auth_requests").countDocuments()).toBe(
      2,
    );
  });

  it("isolates claim, issue, exchange, session and revoke in a shared database", async () => {
    const a = await openBusinessAuthStore(db, "a", "live");
    await a.queueLogin("op", "message", now);
    const b = await openBusinessAuthStore(db, "b", "live");
    const preview = await openBusinessAuthStore(db, "a", "preview");
    for (const other of [b, preview])
      expect(await other.claimLogin(now)).toBeNull();
    const request = await a.claimLogin(now);
    const linkHash = digest("isolated-link");
    for (const other of [b, preview]) {
      expect(
        await other.issueLink(
          request?.requestId as string,
          linkHash,
          now,
          later(LOGIN_LINK_MS),
        ),
      ).toBe(false);
    }
    expect(
      await a.issueLink(
        request?.requestId as string,
        linkHash,
        now,
        later(LOGIN_LINK_MS),
      ),
    ).toBe(true);
    const sessionHash = digest("isolated-session");
    for (const other of [b, preview]) {
      expect(
        await other.exchangeLink(
          linkHash,
          sessionHash,
          now,
          later(BUSINESS_SESSION_MS),
        ),
      ).toBeNull();
    }
    expect(
      await a.exchangeLink(
        linkHash,
        sessionHash,
        now,
        later(BUSINESS_SESSION_MS),
      ),
    ).toEqual({ operatorId: "op" });
    for (const other of [b, preview]) {
      expect(await other.session(sessionHash, now)).toBeNull();
      await other.revoke(sessionHash);
    }
    expect(await a.session(sessionHash, now)).toEqual({ operatorId: "op" });
  });

  it("rejects identical secrets, invalid expiry and excessive lifetimes without consuming the link", async () => {
    const { store, linkHash } = await issued();
    for (const expiresAt of [
      now,
      later(-1),
      later(BUSINESS_SESSION_MS + 1),
      new Date(Number.NaN),
    ]) {
      expect(
        await store.exchangeLink(linkHash, digest("session"), now, expiresAt),
      ).toBeNull();
    }
    expect(
      await store.exchangeLink(
        linkHash,
        linkHash,
        now,
        later(BUSINESS_SESSION_MS),
      ),
    ).toBeNull();
    expect(
      await store.exchangeLink(
        linkHash,
        digest("valid-session"),
        now,
        later(BUSINESS_SESSION_MS),
      ),
    ).not.toBeNull();
    const next = await openBusinessAuthStore(db, "b", "live");
    await next.queueLogin("op", "message", now);
    const requestId = (await next.claimLogin(now))?.requestId as string;
    expect(
      await next.issueLink(
        requestId,
        digest("link"),
        now,
        later(LOGIN_LINK_MS + 1),
      ),
    ).toBe(false);
    expect(await next.issueLink(requestId, digest("link"), now, now)).toBe(
      false,
    );
    expect(
      await next.issueLink(
        requestId,
        digest("link"),
        now,
        later(LOGIN_LINK_MS),
      ),
    ).toBe(true);
  });

  it("creates TTL and scoped unique digest indexes and rejects duplicate session digests atomically", async () => {
    const first = await issued("a", "live", "op-a", "message-a");
    const second = await issued("a", "live", "op-b", "message-b");
    const sessionHash = digest("shared-session");
    await first.store.exchangeLink(
      first.linkHash,
      sessionHash,
      now,
      later(BUSINESS_SESSION_MS),
    );
    await expect(
      second.store.exchangeLink(
        second.linkHash,
        sessionHash,
        now,
        later(BUSINESS_SESSION_MS),
      ),
    ).rejects.toMatchObject({ code: 11000 });
    expect(
      await second.store.exchangeLink(
        second.linkHash,
        digest("different-session"),
        now,
        later(BUSINESS_SESSION_MS),
      ),
    ).not.toBeNull();
    const indexes = await db.collection("business_auth_requests").indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: { purgeAt: 1 }, expireAfterSeconds: 0 }),
        expect.objectContaining({
          key: { businessId: 1, mode: 1, messageKey: 1 },
          unique: true,
        }),
        expect.objectContaining({
          key: { businessId: 1, mode: 1, operatorId: 1, minute: 1 },
          unique: true,
        }),
      ]),
    );
  });

  it("opens several sessions for the same operator in the same minute (Entrar, Google, two browsers)", async () => {
    const store = await openBusinessAuthStore(db, "a", "live");
    const expires = later(BUSINESS_SESSION_MS);
    // «Entrar» (con redelivery de Kapso: mismo sentAt) y luego Google.
    expect(
      await store.openSignupSession("op1", digest("s1"), now, expires),
    ).toBe(true);
    expect(
      await store.openSignupSession("op1", digest("s2"), now, expires),
    ).toBe(true);
    expect(
      await store.openSignupSession(
        "op1",
        digest("s3"),
        later(35_000),
        later(35_000 + BUSINESS_SESSION_MS),
        "google-sub-1",
      ),
    ).toBe(true);
    expect(await store.session(digest("s3"), later(36_000))).toEqual({
      operatorId: "op1",
      identity: "google-sub-1",
    });
    expect(await store.session(digest("s1"), later(36_000))).toEqual({
      operatorId: "op1",
    });
    // Salir y volver a entrar en el mismo minuto.
    await store.revoke(digest("s3"));
    expect(
      await store.openSignupSession(
        "op1",
        digest("s4"),
        later(40_000),
        later(40_000 + BUSINESS_SESSION_MS),
        "google-sub-1",
      ),
    ).toBe(true);
    // La reserva por minuto de las solicitudes de enlace sigue intacta.
    expect(await store.queueLogin("op1", "m-1", now)).toBe("queued");
    expect(await store.queueLogin("op1", "m-2", later(1_000))).toBe("ignored");
    // Un identity vacío no abre nada.
    expect(
      await store.openSignupSession("op1", digest("s5"), now, expires, ""),
    ).toBe(false);
  });
});
