import { describe, expect, it, vi } from "vitest";
import {
  type JobOutcome,
  type TemplateJob,
  type TemplateSender,
  type TemplateStore,
  type TestMode,
  enqueueTemplateTest,
  processNextTemplate,
  templates,
} from "./index.js";

const createdAt = "2026-12-07T10:00:00.000Z";
const claimedAt = "2026-12-07T10:01:00.000Z";
const finishedAt = "2026-12-07T10:02:00.000Z";

class MemoryStore implements TemplateStore {
  jobs = new Map<string, TemplateJob>();

  async insert(job: TemplateJob): Promise<void> {
    if (this.jobs.has(job.id)) throw new Error("Duplicate job");
    this.jobs.set(job.id, { ...job });
  }

  async get(id: string): Promise<TemplateJob | null> {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }

  async claim(mode: TestMode, at: string): Promise<TemplateJob | null> {
    for (const job of this.jobs.values()) {
      if (job.mode === mode && job.status === "queued") {
        job.status = "processing";
        job.updatedAt = at;
        return { ...job };
      }
    }
    return null;
  }

  async finish(id: string, outcome: JobOutcome, at: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || job.status !== "processing") throw new Error("Not claimed");
    this.jobs.set(id, { ...job, ...outcome, updatedAt: at });
  }
}

describe("template test use cases", () => {
  it("encola ambas plantillas con identidad, modo y tiempos inyectados", async () => {
    const store = new MemoryStore();
    for (const template of ["recordatorio", "confirmacion"] as const) {
      const job = await enqueueTemplateTest(
        store,
        template,
        "preview",
        template,
        createdAt,
      );
      expect(job).toEqual({
        id: template,
        template,
        mode: "preview",
        status: "queued",
        createdAt,
        updatedAt: createdAt,
      });
      expect(await store.get(template)).toEqual(job);
    }
  });

  it("propaga un fallo de inserción sin devolver un job inexistente", async () => {
    const store = new MemoryStore();
    vi.spyOn(store, "insert").mockRejectedValue(new Error("Insert failed"));
    await expect(
      enqueueTemplateTest(store, "recordatorio", "live", "a", createdAt),
    ).rejects.toThrow("Insert failed");
    expect(await store.get("a")).toBeNull();
  });

  it("preview genera ambos textos sin llamar al sender y respeta el modo", async () => {
    const store = new MemoryStore();
    const send = vi.fn<TemplateSender["send"]>();
    await enqueueTemplateTest(store, "recordatorio", "live", "live", createdAt);
    for (const template of ["recordatorio", "confirmacion"] as const) {
      await enqueueTemplateTest(
        store,
        template,
        "preview",
        template,
        createdAt,
      );
      const now = vi
        .fn()
        .mockReturnValueOnce(claimedAt)
        .mockReturnValueOnce(finishedAt);
      expect(await processNextTemplate(store, "preview", { send }, now)).toBe(
        true,
      );
      expect(await store.get(template)).toMatchObject({
        status: "previewed",
        preview: templates[template],
        createdAt,
        updatedAt: finishedAt,
      });
    }
    expect(
      await processNextTemplate(store, "preview", null, () => finishedAt),
    ).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(await store.get("live")).toMatchObject({ status: "queued" });
  });

  it("live sin sender falla antes de reservar trabajo", async () => {
    const store = new MemoryStore();
    const claim = vi.spyOn(store, "claim");
    await expect(
      processNextTemplate(store, "live", null, () => claimedAt),
    ).rejects.toThrow("sender");
    expect(claim).not.toHaveBeenCalled();
  });

  it.each([
    { status: "accepted", providerMessageId: "provider-1" },
    { status: "failed" },
    { status: "unknown" },
  ] as const)(
    "persiste $status y nunca vuelve a enviar el job",
    async (outcome) => {
      const store = new MemoryStore();
      await enqueueTemplateTest(store, "confirmacion", "live", "a", createdAt);
      const send = vi.fn<TemplateSender["send"]>().mockResolvedValue(outcome);
      expect(
        await processNextTemplate(store, "live", { send }, () => finishedAt),
      ).toBe(true);
      expect(await store.get("a")).toEqual({
        id: "a",
        template: "confirmacion",
        mode: "live",
        createdAt,
        updatedAt: finishedAt,
        ...outcome,
      });
      expect(
        await processNextTemplate(store, "live", { send }, () => finishedAt),
      ).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith("confirmacion");
    },
  );

  it("un error de transporte queda unknown sin reintentos", async () => {
    const store = new MemoryStore();
    await enqueueTemplateTest(store, "recordatorio", "live", "a", createdAt);
    const send = vi
      .fn<TemplateSender["send"]>()
      .mockRejectedValue(new Error("Timeout after delivery"));
    await processNextTemplate(store, "live", { send }, () => finishedAt);
    expect(await store.get("a")).toMatchObject({ status: "unknown" });
    expect(
      await processNextTemplate(store, "live", { send }, () => finishedAt),
    ).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("un fallo al guardar un envío aceptado se propaga sin reenviar", async () => {
    const store = new MemoryStore();
    await enqueueTemplateTest(store, "recordatorio", "live", "a", createdAt);
    const finish = vi
      .spyOn(store, "finish")
      .mockRejectedValue(new Error("Store unavailable"));
    const send = vi
      .fn<TemplateSender["send"]>()
      .mockResolvedValue({ status: "accepted", providerMessageId: "p1" });
    await expect(
      processNextTemplate(store, "live", { send }, () => claimedAt),
    ).rejects.toThrow("Store unavailable");
    expect(await store.get("a")).toMatchObject({
      status: "processing",
      updatedAt: claimedAt,
    });
    expect(
      await processNextTemplate(store, "live", { send }, () => finishedAt),
    ).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it("un fallo al reclamar se propaga antes de enviar", async () => {
    const store = new MemoryStore();
    vi.spyOn(store, "claim").mockRejectedValue(new Error("Claim failed"));
    const send = vi.fn<TemplateSender["send"]>();
    await expect(
      processNextTemplate(store, "live", { send }, () => claimedAt),
    ).rejects.toThrow("Claim failed");
    expect(send).not.toHaveBeenCalled();
  });

  it("dos procesadores concurrentes envían un job una sola vez", async () => {
    const store = new MemoryStore();
    await enqueueTemplateTest(store, "confirmacion", "live", "a", createdAt);
    const send = vi
      .fn<TemplateSender["send"]>()
      .mockResolvedValue({ status: "accepted", providerMessageId: "p1" });
    const results = await Promise.all([
      processNextTemplate(store, "live", { send }, () => finishedAt),
      processNextTemplate(store, "live", { send }, () => finishedAt),
    ]);
    expect(results).toEqual([true, false]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
