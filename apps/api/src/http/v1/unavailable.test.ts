import type { AddressInfo } from "node:net";
import type { TemplateStore } from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../../index.js";
import { composeV1OrUnavailable } from "./compose/index.js";

// API_V1=on con un rol de Mongo sin permisos en las colecciones nuevas: el api
// no se cae; /v1 responde 503 y los webhooks de pagos siguen (DECISIONS.md D4).
const store: TemplateStore = {
  async insert() {},
  async get() {
    return null;
  },
  async claim() {
    return null;
  },
  async finish() {},
};
// Misma forma que MongoServerError (name, code, codeName, message).
const denied = (collection: string) =>
  Object.assign(
    new Error(
      `not authorized on yacayo to execute command { createIndexes: "${collection}", indexes: [] }`,
    ),
    { name: "MongoServerError", code: 13, codeName: "Unauthorized" },
  );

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

describe("API v1 sin permisos en Mongo", () => {
  it("composeV1 no lanza: deja una línea con el store, la colección y el código", async () => {
    const log = vi.fn();
    const mongo = {
      openEventOutbox: vi.fn(async () => {
        throw denied("app_events");
      }),
    };
    const result = await composeV1OrUnavailable(
      {
        mongo: mongo as never,
        mode: "live",
        business: { businessId: "platform", origin: "https://x" } as never,
        config: { eventsPollMs: 1000, corsOrigins: [] } as never,
        trustProxyHops: 2,
      },
      log,
    );
    expect(result).toBe("unavailable");
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain("API v1 no disponible");
    expect(line).toContain("app_events");
    expect(line).toContain("Unauthorized (13)");
    expect(line).toContain("503");
  });

  it("una falla en las sesiones nombra sus colecciones", async () => {
    const log = vi.fn();
    const outbox = {};
    const mongo = {
      openEventOutbox: vi.fn(async () => outbox),
      openAppSessionStore: vi.fn(async () => {
        throw denied("app_sessions");
      }),
      openOtpStore: vi.fn(async () => ({})),
      openDeviceStore: vi.fn(async () => ({})),
      openAppLimiter: vi.fn(async () => ({})),
    };
    const result = await composeV1OrUnavailable(
      {
        mongo: mongo as never,
        mode: "preview",
        business: {
          businessId: "platform",
          origin: "https://x",
          secret: "s".repeat(32),
          phones: [],
          phoneNumberId: "1",
        } as never,
        config: {
          eventsPollMs: 1000,
          corsOrigins: [],
          otpSecret: "o".repeat(32),
          rateSecret: "r".repeat(32),
        } as never,
        trustProxyHops: 0,
      },
      log,
    );
    expect(result).toBe("unavailable");
    expect(String(log.mock.calls[0]?.[0])).toContain("app_sessions");
  });

  it("/v1 responde 503 y el webhook de pey sigue recibiendo", async () => {
    const receive = vi.fn(async () => ({ status: 200, result: "queued" }));
    const server = createApi({
      store,
      mode: "preview",
      v1Unavailable: true,
      payments: { receive },
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const v1 = await fetch(`${base}/v1/me`);
    expect(v1.status).toBe(503);
    expect(v1.headers.get("retry-after")).toBe("60");
    expect(await v1.json()).toEqual({
      error: { code: "unavailable", message: "Servicio no disponible." },
    });
    expect(
      (await fetch(`${base}/v1/auth/otp`, { method: "POST" })).status,
    ).toBe(503);
    const pey = await fetch(`${base}/webhooks/pey`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(pey.status).toBe(200);
    expect(receive).toHaveBeenCalledTimes(1);
    // Sin API_V1 /v1 no existe.
    const off = createApi({ store, mode: "preview" });
    servers.push(off);
    await new Promise<void>((resolve) => off.listen(0, "127.0.0.1", resolve));
    const offBase = `http://127.0.0.1:${(off.address() as AddressInfo).port}`;
    expect((await fetch(`${offBase}/v1/me`)).status).toBe(404);
  });
});
