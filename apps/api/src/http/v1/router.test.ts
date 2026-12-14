import type { AddressInfo } from "node:net";
import {
  APP_ACCESS_MS,
  APP_REFRESH_MS,
  memoryAppSessions,
  type TemplateStore,
} from "@encorto/application";
import { afterEach, describe, expect, it } from "vitest";
import { createApi } from "../../index.js";
import { hashAppToken } from "./authenticate.js";
import type { V1Dependencies } from "./types.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const ACCESS = "a".repeat(43);
const SIGNUP = "s".repeat(43);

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

async function fixture(v1?: Partial<V1Dependencies>) {
  const appSessions = memoryAppSessions();
  for (const [token, scope, operatorId] of [
    [ACCESS, "operator", "op-1"],
    [SIGNUP, "signup", "prospect-1"],
  ] as const)
    await appSessions.open({
      operatorId,
      phone: "5512345678",
      scope,
      accessHash: hashAppToken(token),
      refreshHash: hashAppToken(`${token}r`),
      now: NOW,
      accessExpiresAt: new Date(NOW.getTime() + APP_ACCESS_MS),
      refreshExpiresAt: new Date(NOW.getTime() + APP_REFRESH_MS),
    });
  const server = createApi({
    store,
    mode: "preview",
    now: () => NOW.toISOString(),
    ...(v1 === undefined
      ? {}
      : {
          v1: {
            appSessions,
            operators: {
              async resolve(id) {
                return id === "op-1"
                  ? { businessId: "biz-1", phone: "5512345678" }
                  : null;
              },
            },
            corsOrigins: ["https://app.example"],
            ...v1,
          },
        }),
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, init);
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("v1 router", () => {
  it("is not mounted without deps.v1", async () => {
    const call = await fixture();
    expect((await call("/v1/me", { headers: bearer(ACCESS) })).status).toBe(
      404,
    );
  });

  it("answers 501 not_implemented for an authenticated operator", async () => {
    const call = await fixture({});
    const res = await call("/v1/charges/abc", { headers: bearer(ACCESS) });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({
      error: { code: "not_implemented", message: "Aún no disponible." },
    });
  });

  it("rejects missing, malformed and unknown bearers with 401", async () => {
    const call = await fixture({});
    for (const headers of [
      {},
      { authorization: "Bearer nope" },
      bearer("b".repeat(43)),
    ]) {
      const res = await call("/v1/me", { headers });
      expect(res.status).toBe(401);
      expect(
        ((await res.json()) as { error: { code: string } }).error.code,
      ).toBe("unauthorized");
    }
  });

  it("lets public routes through without a session", async () => {
    const call = await fixture({});
    const res = await call("/v1/auth/otp", { method: "POST" });
    expect(res.status).toBe(501);
  });

  it("limits signup sessions to phone-level routes", async () => {
    const call = await fixture({});
    expect(
      (await call("/v1/signup/draft", { headers: bearer(SIGNUP) })).status,
    ).toBe(501);
    const res = await call("/v1/me", { headers: bearer(SIGNUP) });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "signup_required",
    );
  });

  it("returns v1-shaped 404 and 405", async () => {
    const call = await fixture({});
    expect((await call("/v1/nope", { headers: bearer(ACCESS) })).status).toBe(
      404,
    );
    const res = await call("/v1/charges", {
      method: "DELETE",
      headers: bearer(ACCESS),
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  it("answers CORS preflight only for allowed origins", async () => {
    const call = await fixture({});
    const ok = await call("/v1/me", {
      method: "OPTIONS",
      headers: { origin: "https://app.example" },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(
      "https://app.example",
    );
    const other = await call("/v1/me", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("applies the limiter through throttle()", async () => {
    const { throttle } = await import("./http.js");
    const ctx = {
      deps: { limiter: async () => 7 } as unknown as V1Dependencies,
      clock: { iso: () => NOW.toISOString(), date: () => NOW },
    };
    await expect(throttle(ctx, "otp", "5512345678")).rejects.toMatchObject({
      code: "rate_limited",
      headers: { "retry-after": "7" },
    });
  });
});
