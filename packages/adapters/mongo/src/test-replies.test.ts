import { MongoServerError } from "mongodb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectTemplateStore } from "./index.js";

const fake = vi.hoisted(() => ({
  connect: vi.fn(),
  close: vi.fn(),
  constructor: vi.fn(),
  collection: vi.fn(),
  jobs: { createIndex: vi.fn() },
  replies: {
    createIndex: vi.fn(),
    insertOne: vi.fn(),
    findOne: vi.fn(),
    aggregate: vi.fn(),
  },
}));

vi.mock("mongodb", async (importOriginal) => {
  const original = await importOriginal<typeof import("mongodb")>();
  return {
    ...original,
    MongoClient: class {
      options;
      constructor(uri: string, options: import("mongodb").MongoClientOptions) {
        fake.constructor(uri, options);
        this.options = new original.MongoClient(uri, options).options;
      }
      connect = fake.connect;
      close = fake.close;
      db() {
        return { collection: fake.collection };
      }
    },
  };
});

const testUri = "mongodb://fixture:fixture-password@fake/test?tls=true";

const record = {
  scope: "chat-a",
  deliveryKey: "delivery-a",
  messageKey: "message-a",
  choice: "confirmo" as const,
  sentAt: "2026-12-07T11:00:00.000+01:00",
  receivedAt: "2026-12-07T12:00:00.000Z",
};

beforeEach(() => {
  vi.resetAllMocks();
  fake.collection.mockImplementation((name: string) =>
    name === "test_replies" ? fake.replies : fake.jobs,
  );
});

describe("Mongo reply store driver contract", () => {
  it("opens lazily once on the same client, with two unique scoped indexes and sentAt ordering", async () => {
    const connection = await connectTemplateStore("mongodb://fake/test");
    expect(fake.collection).toHaveBeenCalledTimes(1);
    expect(fake.collection).toHaveBeenCalledWith("template_jobs");
    const [a, b] = await Promise.all([
      connection.openReplyStore(),
      connection.openReplyStore(),
    ]);
    expect(a).toBe(b);
    expect(fake.constructor).toHaveBeenCalledTimes(1);
    expect(fake.replies.createIndex.mock.calls).toEqual([
      [
        { scope: 1, deliveryKey: 1 },
        { unique: true, timeoutMS: 2_000 },
      ],
      [
        { scope: 1, messageKey: 1 },
        { unique: true, timeoutMS: 2_000 },
      ],
      [{ scope: 1, sentAt: -1 }, { timeoutMS: 2_000 }],
    ]);
    await connection.close();
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("inserts atomically with majority acknowledgement, bounds time and discards raw runtime fields", async () => {
    const { openReplyStore } = await connectTemplateStore(
      "mongodb://fake/test",
    );
    const store = await openReplyStore();
    expect(
      await store.record({ ...record, answer: "secret" } as typeof record),
    ).toBe("recorded");
    expect(fake.replies.insertOne).toHaveBeenCalledTimes(1);
    expect(fake.replies.insertOne).toHaveBeenCalledWith(
      { ...record, sentAt: new Date(record.sentAt) },
      { timeoutMS: 2_000, writeConcern: { w: "majority" } },
    );
    expect(fake.replies.findOne).not.toHaveBeenCalled();
  });

  it.each(["deliveryKey", "messageKey"])(
    "recognizes unique %s collisions without swallowing other errors",
    async (key) => {
      const { openReplyStore } = await connectTemplateStore(
        "mongodb://fake/test",
      );
      const store = await openReplyStore();
      fake.replies.insertOne.mockRejectedValueOnce(
        new MongoServerError({
          code: 11000,
          keyPattern: { scope: 1, [key]: 1 },
        }),
      );
      expect(await store.record(record)).toBe("duplicate");
      for (const error of [
        new MongoServerError({ code: 50, message: "timeout" }),
        new MongoServerError({ code: 13, message: "unauthorized" }),
        new Error("network failure"),
        { code: 11000 },
      ]) {
        fake.replies.insertOne.mockRejectedValueOnce(error);
        await expect(store.record(record)).rejects.toBe(error);
      }
    },
  );

  it("queries only the scope by send instant, not receipt time, returning only summary", async () => {
    const { openReplyStore } = await connectTemplateStore(
      "mongodb://fake/test",
    );
    const store = await openReplyStore();
    fake.replies.findOne.mockResolvedValue({
      ...record,
      sentAt: new Date(record.sentAt),
      _id: "internal",
      answer: "should never escape",
    });
    expect(await store.latest(record.scope)).toEqual({
      choice: record.choice,
      sentAt: "2026-12-07T10:00:00.000Z",
      receivedAt: record.receivedAt,
    });
    expect(fake.replies.findOne).toHaveBeenCalledTimes(1);
    expect(fake.replies.findOne).toHaveBeenCalledWith(
      { scope: record.scope, businessId: { $exists: false } },
      {
        sort: { sentAt: -1 },
        projection: { _id: 0, choice: 1, sentAt: 1, receivedAt: 1 },
        timeoutMS: 2_000,
      },
    );
    fake.replies.findOne.mockResolvedValueOnce(null);
    expect(await store.latest("another-chat")).toBeNull();
    const error = new Error("read failed");
    fake.replies.findOne.mockRejectedValueOnce(error);
    await expect(store.latest(record.scope)).rejects.toBe(error);
  });

  it("propagates index failures and permits retrying lazy initialization", async () => {
    const { openReplyStore } = await connectTemplateStore(
      "mongodb://fake/test",
    );
    const error = new Error("index failed");
    fake.replies.createIndex.mockRejectedValueOnce(error);
    await expect(openReplyStore()).rejects.toBe(error);
    expect(fake.replies.insertOne).not.toHaveBeenCalled();
    expect(await openReplyStore()).toBeDefined();
    expect(fake.constructor).toHaveBeenCalledTimes(1);
  });

  it("stores immutable tenant event dates and normalizes mixed dates before deterministic ordering", async () => {
    fake.collection.mockReturnValue(fake.replies);
    const connection = await connectTemplateStore(testUri, {
      businessId: "a",
      mode: "live",
    });
    const store = await connection.openReplyStore();
    await store.record({
      ...record,
      status: "fake",
      updatedAt: "fake",
    } as typeof record);
    expect(fake.replies.insertOne).toHaveBeenCalledWith(
      {
        ...record,
        sentAt: new Date(record.sentAt),
        receivedAt: new Date(record.receivedAt),
        businessId: "a",
        mode: "live",
      },
      { timeoutMS: 2_000, writeConcern: { w: "majority" } },
    );
    fake.replies.aggregate.mockReturnValue({
      next: async () => ({
        ...record,
        sentAt: new Date(record.sentAt),
        receivedAt: new Date(record.receivedAt),
      }),
    });
    expect(await store.latest(record.scope)).toEqual({
      choice: record.choice,
      sentAt: new Date(record.sentAt).toISOString(),
      receivedAt: record.receivedAt,
    });
    expect(fake.replies.aggregate).toHaveBeenCalledWith(
      [
        { $match: { scope: record.scope, businessId: "a", mode: "live" } },
        {
          $set: {
            sentAt: { $toDate: "$sentAt" },
            receivedAt: { $toDate: "$receivedAt" },
          },
        },
        { $sort: { sentAt: -1, receivedAt: -1, _id: -1 } },
        { $limit: 1 },
        { $project: { _id: 0, choice: 1, sentAt: 1, receivedAt: 1 } },
      ],
      { timeoutMS: 2_000 },
    );
    fake.replies.aggregate.mockReturnValue({ next: async () => null });
    expect(await store.latest(record.scope)).toBeNull();
  });

  it("isolates tenant dedupe, latest and modes while preserving legacy indexes and records", async () => {
    type Document = Record<string, unknown>;
    function memoryReplies() {
      const documents: Document[] = [];
      const uniqueIndexes: string[][] = [];
      const matches = (doc: Document, filter: Document) =>
        Object.entries(filter).every(([key, value]) => doc[key] === value);
      return {
        documents,
        createIndex: vi.fn(
          async (keys: Document, options: { unique?: boolean }) => {
            if (options.unique) uniqueIndexes.push(Object.keys(keys));
          },
        ),
        insertOne: vi.fn(async (doc: Document) => {
          if (
            uniqueIndexes.some((keys) =>
              documents.some((existing) =>
                keys.every((key) => existing[key] === doc[key]),
              ),
            )
          ) {
            throw new MongoServerError({ code: 11000 });
          }
          documents.push(doc);
        }),
        findOne: vi.fn(
          async (filter: Document) =>
            documents.find((doc) =>
              Object.entries(filter).every(([key, value]) =>
                typeof value === "object" &&
                value !== null &&
                "$exists" in value
                  ? Object.hasOwn(doc, key) === value.$exists
                  : doc[key] === value,
              ),
            ) ?? null,
        ),
        aggregate: vi.fn((pipeline: { $match?: Document }[]) => ({
          next: async () =>
            documents.find((doc) => matches(doc, pipeline[0]?.$match ?? {})) ??
            null,
        })),
      };
    }
    const legacy = memoryReplies();
    const tenants = memoryReplies();
    fake.collection.mockImplementation((name: string) =>
      name === "test_replies"
        ? legacy
        : name === "tenant_test_replies"
          ? tenants
          : fake.jobs,
    );
    const uri = testUri;
    const a = await (
      await connectTemplateStore(uri, { businessId: "a", mode: "live" })
    ).openReplyStore();
    const b = await (
      await connectTemplateStore(uri, { businessId: "b", mode: "live" })
    ).openReplyStore();
    const preview = await (
      await connectTemplateStore(uri, { businessId: "a", mode: "preview" })
    ).openReplyStore();
    const lab = await (await connectTemplateStore(uri)).openReplyStore();
    const legacyDoc = { ...record, sentAt: new Date(record.sentAt) };
    legacy.documents.push(legacyDoc);
    expect(await lab.latest(record.scope)).toEqual({
      choice: record.choice,
      sentAt: new Date(record.sentAt).toISOString(),
      receivedAt: record.receivedAt,
    });
    expect(await lab.record(record)).toBe("duplicate");
    expect(await a.latest(record.scope)).toBeNull();
    // Same delivery and message keys can be recorded once per company + mode.
    expect(
      await a.record({
        ...record,
        businessId: "b",
        mode: "preview",
      } as typeof record),
    ).toBe("recorded");
    expect(await b.latest(record.scope)).toBeNull();
    expect(await preview.latest(record.scope)).toBeNull();
    expect(await b.record({ ...record, choice: "reprogramar" })).toBe(
      "recorded",
    );
    expect(await preview.record(record)).toBe("recorded");
    for (const store of [a, b, preview, lab]) {
      expect(await store.record(record)).toBe("duplicate");
      expect(
        await store.record({ ...record, deliveryKey: "other-delivery" }),
      ).toBe("duplicate");
      expect(
        await store.record({ ...record, messageKey: "other-message" }),
      ).toBe("duplicate");
    }
    expect((await a.latest(record.scope))?.choice).toBe(record.choice);
    expect((await b.latest(record.scope))?.choice).toBe("reprogramar");
    expect(tenants.documents).toHaveLength(3);
    expect(tenants.documents[0]).toEqual({
      ...legacyDoc,
      receivedAt: new Date(record.receivedAt),
      businessId: "a",
      mode: "live",
    });
    expect(tenants.createIndex).toHaveBeenCalledWith(
      { businessId: 1, mode: 1, scope: 1, deliveryKey: 1 },
      { unique: true, timeoutMS: 2_000 },
    );
    expect(tenants.createIndex).toHaveBeenCalledWith(
      { businessId: 1, mode: 1, scope: 1, messageKey: 1 },
      { unique: true, timeoutMS: 2_000 },
    );
    expect(tenants.createIndex).toHaveBeenCalledWith(
      { businessId: 1, mode: 1, scope: 1, sentAt: -1, receivedAt: -1, _id: -1 },
      { timeoutMS: 2_000 },
    );
    expect(legacy.createIndex).toHaveBeenCalledTimes(3);
    expect(legacy.createIndex.mock.calls.map(([keys]) => keys)).toEqual([
      { scope: 1, deliveryKey: 1 },
      { scope: 1, messageKey: 1 },
      { scope: 1, sentAt: -1 },
    ]);
    legacy.documents.push({ ...legacyDoc, scope: "foreign", businessId: "b" });
    expect(await lab.latest("foreign")).toBeNull();
    await lab.record({
      ...record,
      scope: "lab-new",
      businessId: "b",
      mode: "live",
    } as typeof record);
    expect(legacy.documents.at(-1)).not.toHaveProperty("businessId");
    expect(legacy.documents.at(-1)).not.toHaveProperty("mode");
  });
});
