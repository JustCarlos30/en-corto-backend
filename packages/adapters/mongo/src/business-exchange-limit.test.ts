import { createHash, randomUUID } from "node:crypto";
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
import { openBusinessExchangeLimit } from "./business-access/exchange-limit.js";
import { openBusinessAuthStore } from "./business-access/store.js";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const now = new Date((Math.floor(Date.now() / 60_000) + 2) * 60_000);
const limits = { perPeer: 2, perBusiness: 3 };

describe("exchange limit validation and driver failures", () => {
  function fixture() {
    const collection = { createIndex: vi.fn(), updateOne: vi.fn() };
    const db = { collection: vi.fn(() => collection) } as unknown as Db;
    return { collection, db };
  }

  it("validates digests, clock and positive integer quotas before writing", async () => {
    const { db, collection } = fixture();
    const reserve = await openBusinessExchangeLimit(db, "a", "live");
    for (const key of [
      "127.0.0.1",
      "$peer.name",
      "a".repeat(63),
      "g".repeat(64),
    ]) {
      await expect(reserve(key, now, limits)).rejects.toThrow(
        "Invalid exchange",
      );
    }
    await expect(
      reserve(digest("a"), new Date(Number.NaN), limits),
    ).rejects.toThrow();
    for (const value of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        reserve(digest("a"), now, { ...limits, perPeer: value }),
      ).rejects.toThrow();
      await expect(
        reserve(digest("a"), now, { ...limits, perBusiness: value }),
      ).rejects.toThrow();
    }
    expect(collection.updateOne).not.toHaveBeenCalled();
  });

  it("propagates index, initialization and uncertain reservation failures", async () => {
    const { db, collection } = fixture();
    const failure = new Error("database unavailable");
    collection.createIndex.mockRejectedValueOnce(failure);
    await expect(openBusinessExchangeLimit(db, "a", "live")).rejects.toBe(
      failure,
    );
    const reserve = await openBusinessExchangeLimit(db, "a", "live");
    collection.updateOne.mockRejectedValueOnce(failure);
    await expect(reserve(digest("a"), now, limits)).rejects.toBe(failure);
    expect(collection.updateOne).toHaveBeenCalledTimes(1);
    collection.updateOne
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(failure);
    await expect(reserve(digest("a"), now, limits)).rejects.toBe(failure);
    expect(collection.updateOne).toHaveBeenCalledTimes(3);
    collection.updateOne.mockRejectedValueOnce(
      new MongoServerError({ code: 11000, message: "unexpected duplicate" }),
    );
    await expect(reserve(digest("a"), now, limits)).rejects.toMatchObject({
      code: 11000,
    });
  });

  it("continues only after a duplicate initialization on the unique scope", async () => {
    const { db, collection } = fixture();
    const reserve = await openBusinessExchangeLimit(db, "a", "live");
    collection.updateOne
      .mockRejectedValueOnce(
        new MongoServerError({
          code: 11000,
          message: "competing initialization",
          keyPattern: { businessId: 1, mode: 1, minute: 1 },
        }),
      )
      .mockResolvedValueOnce({ modifiedCount: 1 });
    expect(await reserve(digest("a"), now, limits)).toBe(0);
    expect(collection.updateOne).toHaveBeenCalledTimes(2);
  });
});

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("exchange limits against shared Mongo", () => {
  let client: MongoClient;
  let db: Db;

  beforeAll(async () => {
    client = new MongoClient(uri as string, {
      serverSelectionTimeoutMS: 2_000,
      retryWrites: false,
    });
    await client.connect();
    db = client.db(`exchange_limit_test_${randomUUID().replaceAll("-", "")}`);
  });
  beforeEach(async () => {
    await db.collection("business_exchange_limits").deleteMany({});
  });
  afterAll(async () => {
    if (db) await db.dropDatabase();
    await client?.close();
  });

  it("charges exactly the peer threshold across replicas without taking others' credit", async () => {
    const [first, second] = await Promise.all([
      openBusinessAuthStore(db, "a", "live"),
      openBusinessAuthStore(db, "a", "live"),
    ]);
    const results = await Promise.all([
      first.reserveExchange(digest("peer-a"), now, limits),
      second.reserveExchange(digest("peer-a").toUpperCase(), now, limits),
      first.reserveExchange(digest("peer-a"), now, limits),
    ]);
    expect(results.sort((a, b) => a - b)).toEqual([0, 0, 60]);
    const collection = db.collection("business_exchange_limits");
    expect(await collection.findOne({})).toMatchObject({
      total: 2,
      peers: [{ key: digest("peer-a"), count: 2 }],
    });
    expect(await second.reserveExchange(digest("peer-b"), now, limits)).toBe(0);
    const full = await collection.findOne({});
    expect(
      await first.reserveExchange(digest("denied-peer"), now, limits),
    ).toBe(60);
    expect(await collection.findOne({})).toEqual(full);
    expect(full?.peers).toHaveLength(2);
    expect(await collection.countDocuments()).toBe(1);
  });

  it("enforces the business threshold atomically for distinct peers", async () => {
    const reserve = await openBusinessExchangeLimit(db, "a", "live");
    const results = await Promise.all(
      ["a", "b", "c", "d"].map((key) => reserve(digest(key), now, limits)),
    );
    expect(results.sort((a, b) => a - b)).toEqual([0, 0, 0, 60]);
    expect(
      await db.collection("business_exchange_limits").findOne({}),
    ).toMatchObject({ total: 3, peers: expect.any(Array) });
    expect(
      (await db.collection("business_exchange_limits").findOne({}))?.peers,
    ).toHaveLength(3);
  });

  it("isolates business and mode and recovers exactly at the next UTC minute without TTL cleanup", async () => {
    const reserve = await openBusinessExchangeLimit(db, "a", "live");
    const one = { perPeer: 1, perBusiness: 1 };
    expect(await reserve(digest("a"), now, one)).toBe(0);
    for (const [businessId, mode] of [
      ["b", "live"],
      ["a", "preview"],
    ] as const) {
      const other = await openBusinessExchangeLimit(db, businessId, mode);
      expect(await other(digest("a"), now, one)).toBe(0);
    }
    expect(
      await reserve(digest("a"), new Date(now.getTime() + 58_999), one),
    ).toBe(2);
    expect(
      await reserve(digest("a"), new Date(now.getTime() + 59_999), one),
    ).toBe(1);
    expect(
      await reserve(digest("a"), new Date(now.getTime() + 60_000), one),
    ).toBe(0);
    const collection = db.collection("business_exchange_limits");
    expect(await collection.countDocuments()).toBe(4);
    const original = await collection.findOne({
      businessId: "a",
      mode: "live",
      minute: now.getTime() / 60_000,
    });
    expect(original).toEqual({
      _id: expect.anything(),
      businessId: "a",
      mode: "live",
      minute: now.getTime() / 60_000,
      total: 1,
      peers: [{ key: digest("a"), count: 1 }],
      purgeAt: new Date(now.getTime() + 120_000),
    });
    expect(await collection.indexes()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: { businessId: 1, mode: 1, minute: 1 },
          unique: true,
        }),
        expect.objectContaining({ key: { purgeAt: 1 }, expireAfterSeconds: 0 }),
      ]),
    );
  });
});
