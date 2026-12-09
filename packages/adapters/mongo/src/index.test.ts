import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectTemplateStore } from "./index.js";

const fake = vi.hoisted(() => ({
  connect: vi.fn(),
  close: vi.fn(),
  createIndex: vi.fn(),
  insertOne: vi.fn(),
  findOne: vi.fn(),
  findOneAndUpdate: vi.fn(),
  updateOne: vi.fn(),
  constructor: vi.fn(),
  collection: vi.fn(),
  countDocuments: vi.fn(),
  openBusinessAuthStore: vi.fn(),
}));

vi.mock("./business-access/store.js", () => ({
  openBusinessAuthStore: fake.openBusinessAuthStore,
}));

vi.mock("mongodb", async (importOriginal) => {
  const original = await importOriginal<typeof import("mongodb")>();
  return {
    ...original,
    MongoClient: class {
      options;
      constructor(uri: string, options: unknown) {
        fake.constructor(uri, options);
        // Keep real driver normalization; only network/persistence is simulated.
        this.options = new original.MongoClient(
          uri,
          options as import("mongodb").MongoClientOptions,
        ).options;
      }
      connect = fake.connect;
      close = fake.close;
      db() {
        return { collection: fake.collection };
      }
    },
  };
});

const liveUri = "mongodb://fixture:fixture-password@fake/test?tls=true";

const job = {
  id: "job-1",
  template: "recordatorio" as const,
  mode: "live" as const,
  status: "queued" as const,
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
};

beforeEach(() => {
  vi.resetAllMocks();
  fake.close.mockResolvedValue(undefined);
  fake.collection.mockReturnValue(fake);
});

describe("Mongo store driver contract", () => {
  it("uses unique _id and strips persistence-only fields", async () => {
    const { store, close } = await connectTemplateStore("mongodb://fake/test");
    await store.insert(job);
    expect(fake.insertOne).toHaveBeenCalledWith({ ...job, _id: job.id });
    fake.findOne.mockResolvedValue({
      ...job,
      _id: job.id,
      privateField: "hidden",
    });
    expect(await store.get(job.id)).toEqual(job);
    fake.findOne.mockResolvedValue(null);
    expect(await store.get("missing")).toBeNull();
    expect(fake.constructor).toHaveBeenCalledWith("mongodb://fake/test", {
      retryWrites: false,
      serverSelectionTimeoutMS: 2_000,
      connectTimeoutMS: 2_000,
      socketTimeoutMS: 2_000,
      timeoutMS: 2_000,
    });
    await close();
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it.each(["preview", "live"] as const)(
    "claims only queued %s atomically in FIFO order",
    async (mode) => {
      const { store } = await connectTemplateStore("mongodb://fake/test");
      const claimed = { ...job, mode, status: "processing", updatedAt: "now" };
      fake.findOneAndUpdate.mockResolvedValue({ ...claimed, _id: job.id });
      expect(await store.claim(mode, "now")).toEqual(claimed);
      expect(fake.findOneAndUpdate).toHaveBeenCalledWith(
        { mode, status: "queued", businessId: { $exists: false } },
        { $set: { status: "processing", updatedAt: "now" } },
        {
          sort: { createdAt: 1, _id: 1 },
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
      fake.findOneAndUpdate.mockResolvedValue(null);
      expect(await store.claim(mode, "now")).toBeNull();
    },
  );

  it.each([
    { status: "unknown" as const },
    { status: "failed" as const },
    { status: "accepted" as const, providerMessageId: "fake-id" },
    { status: "previewed" as const, preview: "text" },
  ])("finishes conditionally with terminal $status", async (outcome) => {
    const { store } = await connectTemplateStore("mongodb://fake/test");
    await store.finish(job.id, outcome, "later");
    expect(fake.updateOne).toHaveBeenCalledWith(
      { _id: job.id, status: "processing", businessId: { $exists: false } },
      { $set: { ...outcome, updatedAt: "later" } },
    );
  });

  it("closes the client if initialization fails without exposing driver errors", async () => {
    fake.createIndex.mockRejectedValue(new Error("secret URI"));
    await expect(connectTemplateStore("mongodb://fake/test")).rejects.toThrow(
      "Could not initialize template store",
    );
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("seals tenant writes, filters every operation and snapshots server scope", async () => {
    const tenant = { businessId: "a", mode: "preview" as const };
    const { store } = await connectTemplateStore("mongodb://fake/test", tenant);
    tenant.businessId = "b";
    expect(fake.collection).toHaveBeenCalledWith("tenant_template_jobs");
    expect(fake.createIndex).toHaveBeenCalledWith({
      businessId: 1,
      mode: 1,
      status: 1,
      createdAt: 1,
      _id: 1,
    });
    const scope = { businessId: "a", mode: "preview" };
    const _id = JSON.stringify(["a", "preview", job.id]);
    await store.insert({
      ...job,
      businessId: "b",
      operatorId: "operator-a",
    } as typeof job);
    expect(fake.insertOne).toHaveBeenCalledWith({
      ...job,
      createdAt: new Date(job.createdAt),
      updatedAt: new Date(job.updatedAt),
      ...scope,
      _id,
      operatorId: "operator-a",
    });
    fake.findOne.mockResolvedValue({
      ...job,
      ...scope,
      _id,
      operatorId: "operator-a",
    });
    expect(await store.get(job.id)).toEqual({
      ...job,
      mode: "preview",
      operatorId: "operator-a",
    });
    expect(fake.findOne).toHaveBeenCalledWith({ _id, ...scope });
    expect(await store.claim("live", "now")).toBeNull();
    expect(fake.findOneAndUpdate).not.toHaveBeenCalled();
    await store.claim("preview", job.updatedAt);
    expect(fake.findOneAndUpdate.mock.calls[0]?.[0]).toEqual({
      ...scope,
      status: "queued",
    });
    await store.finish(
      job.id,
      {
        status: "accepted",
        providerMessageId: "provider",
        businessId: "b",
        mode: "live",
      } as Parameters<typeof store.finish>[1],
      job.updatedAt,
    );
    expect(fake.updateOne).toHaveBeenCalledWith(
      { _id, ...scope, status: "processing" },
      {
        $set: {
          status: "accepted",
          providerMessageId: "provider",
          updatedAt: new Date(job.updatedAt),
          ...scope,
        },
      },
    );
  });

  it.each(["string", "date"])(
    "reads %s tenant timestamps and changes only updatedAt on claim/finish",
    async (format) => {
      const { store } = await connectTemplateStore(liveUri, {
        businessId: "a",
        mode: "live",
      });
      const stored = {
        ...job,
        _id: JSON.stringify(["a", "live", job.id]),
        businessId: "a",
        createdAt: format === "date" ? new Date(job.createdAt) : job.createdAt,
        updatedAt: format === "date" ? new Date(job.updatedAt) : job.updatedAt,
      };
      fake.findOne.mockResolvedValue(stored);
      expect(await store.get(job.id)).toEqual(job);
      const at = "2026-12-08T12:00:00.000Z";
      fake.findOneAndUpdate.mockResolvedValue({
        ...stored,
        status: "processing",
        updatedAt: new Date(at),
      });
      expect(await store.claim("live", at)).toEqual({
        ...job,
        status: "processing",
        updatedAt: at,
      });
      expect(fake.findOneAndUpdate.mock.calls[0]?.[1]).toEqual({
        $set: {
          status: "processing",
          updatedAt: new Date(at),
          businessId: "a",
          mode: "live",
        },
      });
      await store.finish(job.id, { status: "failed" }, at);
      expect(fake.updateOne.mock.calls[0]?.[1]).toEqual({
        $set: {
          status: "failed",
          updatedAt: new Date(at),
          businessId: "a",
          mode: "live",
        },
      });
    },
  );

  it("requires tenant scope for auth and opens its store lazily with retry", async () => {
    const lab = await connectTemplateStore("mongodb://fake/test");
    await expect(lab.openBusinessAuthStore()).rejects.toThrow(
      "Business scope required",
    );
    expect(fake.openBusinessAuthStore).not.toHaveBeenCalled();
    const tenant = await connectTemplateStore(liveUri, {
      businessId: "a",
      mode: "live",
    });
    const error = new Error("index failed");
    fake.openBusinessAuthStore
      .mockRejectedValueOnce(error)
      .mockResolvedValue({});
    await expect(tenant.openBusinessAuthStore()).rejects.toBe(error);
    const [a, b] = await Promise.all([
      tenant.openBusinessAuthStore(),
      tenant.openBusinessAuthStore(),
    ]);
    expect(a).toBe(b);
    expect(fake.openBusinessAuthStore).toHaveBeenCalledTimes(2);
    expect(fake.openBusinessAuthStore).toHaveBeenLastCalledWith(
      expect.anything(),
      "a",
      "live",
    );
  });

  it("isolates A, B, modes and legacy jobs and usage in a shared database", async () => {
    type Document = Record<string, unknown>;
    const collections = new Map<string, ReturnType<typeof memoryCollection>>();
    function memoryCollection() {
      const documents: Document[] = [];
      const matches = (doc: Document, filter: Document) =>
        Object.entries(filter).every(([key, value]) =>
          typeof value === "object" && value !== null && "$exists" in value
            ? Object.hasOwn(doc, key) === value.$exists
            : doc[key] === value,
        );
      return {
        documents,
        createIndex: vi.fn(),
        insertOne: async (doc: Document) => {
          documents.push({ ...doc });
        },
        findOne: async (filter: Document) =>
          documents.find((doc) => matches(doc, filter)) ?? null,
        findOneAndUpdate: async (
          filter: Document,
          update: { $set: Document },
        ) => {
          const doc = documents.find((doc) => matches(doc, filter));
          return doc ? Object.assign(doc, update.$set) : null;
        },
        updateOne: async (filter: Document, update: { $set: Document }) => {
          const doc = documents.find((doc) => matches(doc, filter));
          if (doc) Object.assign(doc, update.$set);
        },
        countDocuments: async (filter: Document) =>
          documents.filter((doc) => matches(doc, filter)).length,
      };
    }
    fake.collection.mockImplementation((name: string) => {
      if (!collections.has(name)) collections.set(name, memoryCollection());
      return collections.get(name);
    });
    const uri = "mongodb://fixture:fixture-password@fake/shared?tls=true";
    const a = await connectTemplateStore(uri, {
      businessId: "a",
      mode: "live",
    });
    const b = await connectTemplateStore(uri, {
      businessId: "b",
      mode: "live",
    });
    const preview = await connectTemplateStore(uri, {
      businessId: "a",
      mode: "preview",
    });
    const lab = await connectTemplateStore(uri);
    await a.store.insert(job);
    expect(await b.store.get(job.id)).toBeNull();
    expect(await preview.store.get(job.id)).toBeNull();
    expect(await lab.store.get(job.id)).toBeNull();
    expect(await b.store.claim("live", job.updatedAt)).toBeNull();
    await b.store.finish(job.id, { status: "failed" }, job.updatedAt);
    expect((await a.store.get(job.id))?.status).toBe("queued");
    for (const connection of [b, preview, lab])
      await connection.store.insert(job);
    await a.store.claim("live", job.updatedAt);
    await b.store.finish(job.id, { status: "failed" }, job.updatedAt);
    await a.store.finish(
      job.id,
      { status: "accepted", providerMessageId: "p-a" },
      job.updatedAt,
    );
    expect((await b.store.get(job.id))?.status).toBe("queued");
    expect((await preview.store.get(job.id))?.mode).toBe("preview");
    // Old mixed collections must not make business documents visible to lab.
    collections
      .get("template_jobs")
      ?.documents.push({ ...job, _id: "foreign", businessId: "a" });
    expect(await lab.store.get("foreign")).toBeNull();
    await lab.store.claim("live", "now");
    expect(await lab.store.claim("live", "now")).toBeNull();
    await lab.store.finish("foreign", { status: "failed" }, "now");
    expect(
      collections
        .get("template_jobs")
        ?.documents.find((doc) => doc._id === "foreign")?.status,
    ).toBe("queued");
    fake
      .collection("tenant_test_replies")
      .documents.push(
        { businessId: "a", mode: "live" },
        { businessId: "b", mode: "live" },
        { businessId: "a", mode: "preview" },
        { businessId: "a", mode: "live" },
      );
    fake.collection("test_replies").documents.push({}, { businessId: "a" });
    expect(await a.usage()).toEqual({
      templateRequests: 1,
      acceptedTemplates: 1,
      replies: 2,
    });
    expect(await b.usage()).toEqual({
      templateRequests: 1,
      acceptedTemplates: 0,
      replies: 1,
    });
    expect(await preview.usage()).toEqual({
      templateRequests: 1,
      acceptedTemplates: 0,
      replies: 1,
    });
    expect(await lab.usage()).toEqual({
      templateRequests: 1,
      acceptedTemplates: 0,
      replies: 1,
    });
  });
});
