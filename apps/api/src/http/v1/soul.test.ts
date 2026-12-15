import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  APP_ACCESS_MS,
  APP_REFRESH_MS,
  memoryAppSessions,
  memorySoulStore,
} from "@encorto/application";
import { afterEach, describe, expect, it } from "vitest";
import { hashAppToken } from "./authenticate.js";
import { V1_OPERATIONS } from "./registry.js";
import { v1Route } from "./router.js";
import type { V1Dependencies } from "./types.js";

// /v1/soul (D18): alma del equipo por consultorio; PUT reemplaza todo.
const NOW = new Date("2026-12-14T18:00:00.000Z");
const ORIGIN = "https://panel.example";
const ACCESS = "a".repeat(43);
const BIZ = "c00000000000000000001";
const OTHER = "c00000000000000000002";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

async function fixture(extra: Partial<V1Dependencies>) {
  const appSessions = memoryAppSessions();
  for (const [operatorId, token, phone] of [
    ["op-1", ACCESS, "5512345678"],
    ["op-2", "b".repeat(43), "5587654321"],
  ] as const)
    await appSessions.open({
      operatorId,
      phone,
      scope: "operator",
      accessHash: hashAppToken(token),
      refreshHash: hashAppToken(`${token}r`),
      now: NOW,
      accessExpiresAt: new Date(NOW.getTime() + APP_ACCESS_MS),
      refreshExpiresAt: new Date(NOW.getTime() + APP_REFRESH_MS),
    });
  const route = v1Route(
    {
      appSessions,
      operators: {
        resolve: async (id) =>
          id === "op-1"
            ? { businessId: BIZ, phone: "5512345678" }
            : id === "op-2"
              ? { businessId: OTHER, phone: "5587654321" }
              : null,
      },
      ...extra,
    },
    V1_OPERATIONS,
    { iso: () => NOW.toISOString(), date: () => NOW },
    {
      operator: async (req) => (req.headers.cookie === "s=ok" ? "op-1" : null),
      sameOrigin: (req) => req.headers.origin === ORIGIN,
    },
  );
  const server = createServer((req, res) => {
    void route(req, res, (req.url ?? "").split("?")[0] ?? "");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, init);
}

const bearer = { authorization: `Bearer ${ACCESS}` };
const put = (body: unknown, headers: Record<string, string> = bearer) => ({
  method: "PUT",
  headers: { ...headers, "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const soul = {
  voice: "formal",
  treatment: "usted",
  introduction: "Le escribe el consultorio de la Dra. Ana.",
  rules: "No agendo domingos\nPido anticipo de 200",
};

/** Un store por consultorio, como `forBusiness(businessId)`. */
function souls() {
  const byBusiness = new Map<string, ReturnType<typeof memorySoulStore>>();
  const opened: string[] = [];
  return {
    opened,
    byBusiness,
    deps: {
      soul: {
        open: async (businessId: string) => {
          opened.push(businessId);
          let store = byBusiness.get(businessId);
          if (!store) {
            store = memorySoulStore();
            byBusiness.set(businessId, store);
          }
          return store;
        },
      },
    } satisfies Partial<V1Dependencies>,
  };
}

describe("v1 alma del equipo", () => {
  it("sin sesión 401 y sin deps 501", async () => {
    const call = await fixture({});
    expect((await call("/v1/soul")).status).toBe(401);
    expect((await call("/v1/soul", { headers: bearer })).status).toBe(501);
    expect((await call("/v1/soul", put(soul))).status).toBe(501);
  });

  it("GET sin guardar: valores por omisión y updatedAt null", async () => {
    const s = souls();
    const call = await fixture(s.deps);
    const res = await call("/v1/soul", { headers: bearer });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      voice: "cercana",
      treatment: "tu",
      introduction: "",
      rules: "",
      updatedAt: null,
    });
    expect(s.opened).toEqual([BIZ]);
  });

  it("PUT reemplaza todo y GET devuelve lo guardado, sin quién lo guardó", async () => {
    const s = souls();
    const call = await fixture(s.deps);
    const saved = await call("/v1/soul", put(soul));
    expect(saved.status).toBe(200);
    const body = await saved.json();
    expect(body).toEqual({ ...soul, updatedAt: NOW.toISOString() });
    expect(body).not.toHaveProperty("updatedBy");
    expect(s.byBusiness.get(BIZ)?.saved()).toMatchObject({
      updatedBy: "op-1",
    });
    // Mandar de vuelta lo que dio GET (con updatedAt) también vale.
    const again = await call(
      "/v1/soul",
      put({ ...body, voice: "directa", rules: "" }),
    );
    expect(await again.json()).toEqual({
      ...soul,
      voice: "directa",
      rules: "",
      updatedAt: NOW.toISOString(),
    });
    expect(
      await (await call("/v1/soul", { headers: bearer })).json(),
    ).toMatchObject({ voice: "directa", rules: "" });
  });

  it("cada consultorio tiene su alma (el businessId sale del registro)", async () => {
    const s = souls();
    const call = await fixture(s.deps);
    await call("/v1/soul", put(soul));
    const other = await call("/v1/soul", {
      headers: { authorization: `Bearer ${"b".repeat(43)}` },
    });
    expect(await other.json()).toMatchObject({ updatedAt: null });
    expect(s.opened).toEqual([BIZ, OTHER]);
  });

  it("400 con el error de v1 para enums, largos, control y campos faltantes", async () => {
    const s = souls();
    const call = await fixture(s.deps);
    for (const body of [
      { ...soul, voice: "amable" },
      { ...soul, treatment: "tú" },
      { ...soul, introduction: "a".repeat(161) },
      { ...soul, rules: "r".repeat(601) },
      { ...soul, introduction: "Hola\nAna" },
      { ...soul, rules: "uno\u0000dos" },
      { voice: "cercana", treatment: "tu" },
      [soul],
      "no es json",
    ]) {
      const res = await call("/v1/soul", put(body));
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({
        error: { code: "bad_request", message: expect.any(String) },
      });
    }
    expect(s.byBusiness.get(BIZ)?.saved() ?? null).toBeNull();
  });

  it("503 si el alma no está disponible (p. ej. sin permisos en Atlas)", async () => {
    const call = await fixture({ soul: { open: async () => undefined } });
    for (const init of [{ headers: bearer }, put(soul)]) {
      const res = await call("/v1/soul", init);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({
        error: { code: "unavailable" },
      });
    }
  });

  it("con la cookie del panel, PUT exige el mismo origen", async () => {
    const s = souls();
    const call = await fixture(s.deps);
    const cross = await call(
      "/v1/soul",
      put(soul, { cookie: "s=ok", origin: "https://otro.example" }),
    );
    expect(cross.status).toBe(403);
    const same = await call(
      "/v1/soul",
      put(soul, { cookie: "s=ok", origin: ORIGIN }),
    );
    expect(same.status).toBe(200);
  });
});
