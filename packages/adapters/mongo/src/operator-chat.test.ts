import { randomUUID } from "node:crypto";
import type { ChatTask, OperatorMessage } from "@encorto/application";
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
import { connectTemplateStore } from "./index.js";
import { openOperatorChatStore } from "./operator-chat/store.js";

const now = new Date(Math.ceil(Date.now() / 1_000) * 1_000);
const later = (ms: number) => new Date(now.getTime() + ms);
const message = (
  messageKey: string,
  sentAt = now,
): OperatorMessage & { command: "uso" } => ({
  operatorId: "op",
  messageKey,
  sentAt: sentAt.toISOString(),
  command: "uso",
});

describe("operator chat uncertain writes", () => {
  it("propagates failures without replay and recognizes only duplicate-key errors", async () => {
    const collection = {
      createIndex: vi.fn(),
      findOne: vi.fn().mockResolvedValue(null),
      insertOne: vi.fn(),
      findOneAndUpdate: vi.fn(),
      updateOne: vi.fn(),
    };
    const store = await openOperatorChatStore(
      { collection: () => collection } as unknown as Db,
      "a",
      "preview",
    );
    const failure = new Error("uncertain write");
    collection.insertOne.mockRejectedValueOnce(failure);
    await expect(store.enqueue(message("m"), now)).rejects.toBe(failure);
    expect(collection.insertOne).toHaveBeenCalledTimes(1);
    collection.insertOne.mockRejectedValueOnce(
      new MongoServerError({ code: 11000, message: "duplicate" }),
    );
    expect(await store.enqueue(message("m"), now)).toBe("duplicate");
    collection.findOneAndUpdate.mockRejectedValueOnce(failure);
    await expect(store.claim(now)).rejects.toBe(failure);
    expect(collection.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(collection.updateOne).not.toHaveBeenCalled();
  });
});

describe("pointer replies (OPERATOR_WHATSAPP=pointer)", () => {
  it("opening the store (api) never touches operator_chat_pointers; the worker creates its TTL on first use", async () => {
    const used: string[] = [];
    const collections = new Map<
      string,
      Record<string, ReturnType<typeof vi.fn>>
    >();
    const db = {
      collection: (name: string) => {
        let c = collections.get(name);
        if (!c) {
          c = {
            createIndex: vi.fn(async () => {
              used.push(`${name}.createIndex`);
            }),
            updateOne: vi.fn(async () => {
              used.push(`${name}.updateOne`);
              return { modifiedCount: 0, upsertedCount: 1 };
            }),
          };
          collections.set(name, c);
        }
        return c;
      },
    } as unknown as Db;
    const store = await openOperatorChatStore(db, "a", "preview");
    expect(used.filter((u) => u.startsWith("operator_chat_pointers"))).toEqual(
      [],
    );
    await store.reservePointer?.("op", now, 3_600_000);
    await store.reservePointer?.("op", later(3_600_000), 3_600_000);
    expect(used.filter((u) => u.startsWith("operator_chat_pointers"))).toEqual([
      "operator_chat_pointers.createIndex",
      "operator_chat_pointers.updateOne",
      "operator_chat_pointers.updateOne",
    ]);
    expect(
      collections.get("operator_chat_pointers")?.createIndex,
    ).toHaveBeenCalledWith(
      { purgeAt: 1 },
      expect.objectContaining({ expireAfterSeconds: 0 }),
    );
  });

  it("reserves once per window: only an insert or an old record wins", async () => {
    const collection = {
      createIndex: vi.fn(),
      updateOne: vi.fn(),
    };
    const store = await openOperatorChatStore(
      { collection: () => collection } as unknown as Db,
      "a",
      "preview",
    );
    const reserve = store.reservePointer;
    if (!reserve) throw new Error("reservePointer missing");
    collection.updateOne.mockResolvedValueOnce({
      modifiedCount: 0,
      upsertedCount: 1,
    });
    expect(await reserve("op", now, 3_600_000)).toBe(true);
    expect(collection.updateOne).toHaveBeenLastCalledWith(
      {
        _id: JSON.stringify(["a", "preview", "pointer:op"]),
        sentAt: { $lte: later(-3_600_000) },
      },
      {
        $set: {
          businessId: "a",
          mode: "preview",
          sentAt: now,
          purgeAt: later(3_600_000),
        },
      },
      expect.objectContaining({ upsert: true }),
    );
    collection.updateOne.mockRejectedValueOnce(
      new MongoServerError({ code: 11000, message: "duplicate" }),
    );
    expect(await reserve("op", now, 3_600_000)).toBe(false);
    collection.updateOne.mockResolvedValueOnce({
      modifiedCount: 1,
      upsertedCount: 0,
    });
    expect(await reserve("op", later(3_600_000), 3_600_000)).toBe(true);
    const failure = new Error("uncertain write");
    collection.updateOne.mockRejectedValueOnce(failure);
    await expect(reserve("op", now, 3_600_000)).rejects.toBe(failure);
    await expect(reserve("", now, 3_600_000)).rejects.toThrow();
  });
});

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("operator chat against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  beforeAll(async () => {
    client = new MongoClient(uri as string, {
      serverSelectionTimeoutMS: 2_000,
      retryWrites: false,
    });
    await client.connect();
    db = client.db(`operator_chat_test_${randomUUID().replaceAll("-", "")}`);
  });
  beforeEach(async () => {
    for (const name of [
      "operator_chat_commands",
      "business_auth_requests",
      "tenant_template_jobs",
    ]) {
      await db.collection(name).deleteMany({});
    }
  });
  afterAll(async () => {
    if (db) await db.dropDatabase();
    await client?.close();
  });

  async function login(
    businessId = "a",
    mode: "live" | "preview" = "preview",
    operatorId = "op",
    at = later(-60_000),
  ) {
    const auth = await openBusinessAuthStore(db, businessId, mode);
    const secret = randomUUID();
    await auth.queueLogin(operatorId, secret, at);
    const request = await auth.claimLogin(at);
    if (!request) throw new Error("No login fixture");
    await auth.issueLink(
      request.requestId,
      `link-${secret}`,
      at,
      new Date(at.getTime() + 600_000),
    );
    expect(
      await auth.exchangeLink(`link-${secret}`, secret, at, later(3_600_000)),
    ).toEqual({ operatorId });
    return { auth, secret };
  }
  async function task(id: string, businessId = "a") {
    const store = await openOperatorChatStore(db, businessId, "preview");
    await store.enqueue(message(id), now);
    const claimed = await store.claim(now);
    expect(claimed?.id).toBe(id);
    return { store, task: claimed as ChatTask };
  }

  it("deduplicates atomically across deliveries and store instances, preserving the pseudonym and minimal BSON history", async () => {
    const { secret } = await login();
    const stores = await Promise.all(
      Array.from({ length: 12 }, () =>
        openOperatorChatStore(db, "a", "preview"),
      ),
    );
    const results = await Promise.all(
      stores.map((store, i) =>
        store.enqueue(
          {
            ...message("same-pseudonym"),
            deliveryKey: `delivery-${i}`,
            text: "sensitive",
          } as ReturnType<typeof message>,
          now,
        ),
      ),
    );
    expect(results.filter((r) => r === "queued")).toHaveLength(1);
    const claims = await Promise.all(stores.map((store) => store.claim(now)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claimed = claims.find(Boolean) as ChatTask;
    expect(claimed).toEqual({
      id: "same-pseudonym",
      operatorId: "op",
      command: "uso",
      grantId: expect.any(String),
    });
    expect(claimed.grantId).not.toBe(secret);
    const record = await db.collection("operator_chat_commands").findOne({});
    expect(Object.keys(record ?? {}).sort()).toEqual(
      [
        "_id",
        "businessId",
        "mode",
        "messageKey",
        "operatorId",
        "command",
        "grantId",
        "status",
        "sentAt",
        "createdAt",
        "updatedAt",
        "claimedAt",
        "purgeAt",
      ].sort(),
    );
    for (const field of [
      "sentAt",
      "createdAt",
      "updatedAt",
      "claimedAt",
      "purgeAt",
    ])
      expect(record?.[field]).toBeInstanceOf(Date);
    expect(record?.purgeAt).toEqual(later(86_400_000));
    expect(await stores[0]?.authorized(claimed, now)).toBe(true);
    await stores[0]?.finish(claimed.id, "unknown", now);
    expect(await stores[0]?.authorized(claimed, now)).toBe(false);
    expect(await stores[0]?.claim(later(1))).toBeNull();
    expect(await stores[0]?.enqueue(message(claimed.id), later(1))).toBe(
      "duplicate",
    );
    const indexes = await db.collection("operator_chat_commands").indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: { businessId: 1, mode: 1, messageKey: 1 },
          unique: true,
        }),
        expect.objectContaining({ key: { purgeAt: 1 }, expireAfterSeconds: 0 }),
      ]),
    );
  });

  it("seals denial before exchange, including ambiguous same-second timestamps and legacy sessions", async () => {
    const store = await openOperatorChatStore(db, "a", "preview");
    await store.enqueue(message("before"), now);
    await login("a", "preview", "op", later(500));
    const denied = (await store.claim(later(1_000))) as ChatTask;
    expect(denied.grantId).toBeNull();
    expect(await store.authorized(denied, later(1_000))).toBe(false);
    // A delayed pre-login message cannot borrow a session from that same second.
    await store.enqueue(message("same-second"), later(1_000));
    expect((await store.claim(later(1_000)))?.grantId).toBeNull();
    await store.enqueue(message("after", later(1_000)), later(1_000));
    const valid = (await store.claim(later(1_000))) as ChatTask;
    expect(await store.authorized(valid, later(1_000))).toBe(true);
    await db
      .collection("business_auth_requests")
      .updateMany({}, { $unset: { authenticatedAt: "" } });
    expect(await store.authorized(valid, later(1_000))).toBe(false);
    await store.enqueue(message("legacy", later(2_000)), later(2_000));
    expect((await store.claim(later(2_000)))?.grantId).toBeNull();
  });

  it("rejects expired and revoked grants and never revives a sealed grant after reauthentication", async () => {
    const { auth, secret } = await login();
    const { store, task: claimed } = await task("m");
    expect(await store.authorized(claimed, now)).toBe(true);
    await db
      .collection("business_auth_requests")
      .updateMany({}, { $set: { sessionExpiresAt: now } });
    expect(await store.authorized(claimed, now)).toBe(false);
    await auth.revoke(secret);
    await login("a", "preview", "op", now);
    expect(await store.authorized(claimed, now)).toBe(false);
    expect(await store.authorized({ ...claimed, grantId: secret }, now)).toBe(
      false,
    );
  });

  it.each(["browser", "chat"])(
    "%s logout revokes prior same-operator sessions only, across neither business nor mode",
    async (kind) => {
      const old = await login();
      const current = await login("a", "preview", "op", now);
      const other = await login("a", "preview", "other");
      const tenant = await login("b");
      const live = await login("a", "live");
      const { store, task: claimed } = await task("logout");
      if (kind === "browser") await current.auth.revoke(current.secret);
      else await store.signOut(claimed, now);
      for (const session of [old, current])
        expect(await session.auth.session(session.secret, now)).toBeNull();
      for (const session of [other, tenant, live])
        expect(await session.auth.session(session.secret, now)).not.toBeNull();
      expect(await store.authorized(claimed, now)).toBe(false);
      await login("a", "preview", "op", later(60_000));
      expect(await store.authorized(claimed, later(60_000))).toBe(false);
    },
  );

  it("isolates grants, queue, task identity and finalization by tenant and mode", async () => {
    await login();
    const { store, task: claimed } = await task("m");
    for (const [businessId, mode] of [
      ["b", "preview"],
      ["a", "live"],
    ] as const) {
      const other = await openOperatorChatStore(db, businessId, mode);
      expect(await other.claim(now)).toBeNull();
      expect(await other.authorized(claimed, now)).toBe(false);
      await other.signOut(claimed, now);
      await other.finish(claimed.id, "denied", now);
      await other.enqueue(message("m"), now);
      expect((await other.claim(now))?.grantId).toBeNull();
    }
    expect(await store.authorized(claimed, now)).toBe(true);
    expect(
      await store.authorized({ ...claimed, operatorId: "other" }, now),
    ).toBe(false);
    expect(await store.authorized({ ...claimed, command: "salir" }, now)).toBe(
      false,
    );
  });

  it("pointer reservations: once per window, per tenant, concurrent-safe", async () => {
    await db.collection("operator_chat_pointers").deleteMany({});
    const a = await openOperatorChatStore(db, "a", "preview");
    const b = await openOperatorChatStore(db, "b", "preview");
    const hour = 3_600_000;
    const wins = await Promise.all(
      Array.from({ length: 5 }, () => a.reservePointer?.("op", now, hour)),
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await a.reservePointer?.("op", later(hour - 1_000), hour)).toBe(
      false,
    );
    expect(await b.reservePointer?.("op", now, hour)).toBe(true);
    expect(await a.reservePointer?.("op", later(hour), hour)).toBe(true);
  });

  it("claims only recent messages once; never recycles uncertain processing commands", async () => {
    const store = await openOperatorChatStore(db, "a", "preview");
    await store.enqueue(message("stale", later(-300_000)), later(-300_000));
    await store.enqueue(message("delayed", later(-300_000)), now);
    await store.enqueue(message("future", later(1_000)), later(1_000));
    expect(await store.claim(now)).toBeNull();
    await store.enqueue(message("fresh"), now);
    expect((await store.claim(now))?.id).toBe("fresh");
    expect(await store.claim(later(301_000))).toBeNull();
  });

  it("claims only the requested queued template id using the connected tenant jobs collection", async () => {
    const connectionUri = new URL(uri as string);
    connectionUri.pathname = `/${db.databaseName}`;
    const connection = await connectTemplateStore(connectionUri.toString(), {
      businessId: "a",
      mode: "preview",
    });
    const other = await connectTemplateStore(connectionUri.toString(), {
      businessId: "b",
      mode: "preview",
    });
    const unscoped = await connectTemplateStore(connectionUri.toString());
    try {
      await expect(unscoped.openOperatorChatStore()).rejects.toThrow(
        "Business scope required",
      );
      expect(
        await unscoped.claimChatTemplateById("first", now.toISOString()),
      ).toBeNull();
      for (const id of ["first", "requested"])
        await connection.store.insert({
          id,
          template: "recordatorio",
          mode: "preview",
          status: "queued",
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        });
      expect(
        await other.claimChatTemplateById("requested", now.toISOString()),
      ).toBeNull();
      expect(
        await connection.claimChatTemplateById("missing", now.toISOString()),
      ).toBeNull();
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          connection.claimChatTemplateById("requested", now.toISOString()),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(results.find(Boolean)).toMatchObject({
        id: "requested",
        status: "processing",
      });
      expect(await connection.store.get("first")).toMatchObject({
        status: "queued",
      });
      expect(
        await connection.claimChatTemplateById("requested", now.toISOString()),
      ).toBeNull();
      expect(await connection.openOperatorChatStore()).toBe(
        await connection.openOperatorChatStore(),
      );
    } finally {
      await Promise.all([connection.close(), other.close(), unscoped.close()]);
    }
  });
});
