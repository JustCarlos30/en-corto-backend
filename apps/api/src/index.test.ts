import type { AddressInfo } from "node:net";
import type { TemplateJob, TemplateStore } from "@encorto/application";
import { afterEach, describe, expect, it } from "vitest";
import { type ApiDependencies, createApi } from "./index.js";

const servers: ReturnType<typeof createApi>[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

async function fixture(options: Partial<ApiDependencies> = {}) {
  const jobs = new Map<string, TemplateJob>();
  const store: TemplateStore = {
    async insert(job) {
      jobs.set(job.id, job);
    },
    async get(id) {
      return jobs.get(id) ?? null;
    },
    async claim() {
      return null;
    },
    async finish() {},
  };
  const server = createApi({
    store,
    mode: "preview",
    id: () => "test-id",
    ...options,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    jobs,
    get: (path: string, token?: string) =>
      fetch(`${base}${path}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }),
    post: (body: unknown, token?: string) =>
      fetch(`${base}/template-tests`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      }),
  };
}

describe("template API", () => {
  it("enqueues with 202, reads the public job and returns 404 for missing ids", async () => {
    const api = await fixture();
    const response = await api.post({
      template: "recordatorio",
      mode: "preview",
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      id: "test-id",
      status: "queued",
      mode: "preview",
    });
    const job = api.jobs.get("test-id");
    api.jobs.set(
      "test-id",
      Object.assign({}, job, {
        recipient: "private",
        providerMessageId: "private",
      }) as TemplateJob,
    );
    const read = await api.get("/template-tests/test-id");
    expect(read.status).toBe(200);
    expect(await read.json()).not.toHaveProperty("recipient");
    expect((await api.get("/template-tests/missing")).status).toBe(404);
  });

  it("hides live jobs after switching the API to preview", async () => {
    const api = await fixture();
    api.jobs.set("old", {
      id: "old",
      template: "recordatorio",
      status: "accepted",
      mode: "live",
      createdAt: "date",
      updatedAt: "date",
    });
    expect((await api.get("/template-tests/old")).status).toBe(404);
  });

  it.each([
    { template: "recordatorio", mode: "preview", to: "recipient" },
    { template: { value: "recordatorio" }, mode: "preview" },
    { template: "recordatorio", mode: ["preview"] },
    { template: "recordatorio", mode: "preview", recipient: "recipient" },
    { template: "recordatorio", mode: "preview", extra: true },
    { template: "recordatorio", mode: "live" },
    { template: "invalid", mode: "preview" },
    { template: "recordatorio" },
    [],
    null,
  ])("rejects invalid input without enqueuing: %j", async (body) => {
    const api = await fixture();
    expect((await api.post(body)).status).toBe(400);
    expect(api.jobs.size).toBe(0);
  });

  it("fails closed in live without business even with a bearer configured", async () => {
    await expect(
      fixture({ mode: "live", token: "test-secret" }),
    ).rejects.toThrow("Live API requires business configuration");
    await expect(fixture({ mode: "live" })).rejects.toThrow(
      "Live API requires business configuration",
    );
  });

  it("limits payloads and sanitizes storage errors", async () => {
    const api = await fixture();
    expect((await api.post({ padding: "x".repeat(3000) })).status).toBe(413);
    const failing = await fixture({
      store: {
        async insert() {
          throw new Error("secret phone database URI");
        },
        async get() {
          throw new Error("secret");
        },
        async claim() {
          return null;
        },
        async finish() {},
      },
    });
    const response = await failing.post({
      template: "confirmacion",
      mode: "preview",
    });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("secret");
  });

  it("reports readiness and exposes both template previews", async () => {
    const api = await fixture();
    expect((await api.get("/health")).status).toBe(200);
    const response = await api.get("/templates");
    expect(await response.json()).toEqual({
      templates: [
        { template: "recordatorio", preview: expect.any(String) },
        { template: "confirmacion", preview: expect.any(String) },
      ],
    });
    const disconnected = await fixture({ isConnected: async () => false });
    expect((await disconnected.get("/health")).status).toBe(503);
  });

  it("accepts proxied requests with many headers (CloudFront + ALB + provider)", async () => {
    const api = await fixture();
    const base = new URL((await api.get("/health")).url).origin;
    const headers = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`x-proxy-${i}`, "1"]),
    );
    expect((await fetch(`${base}/health`, { headers })).status).toBe(200);
  });
});
