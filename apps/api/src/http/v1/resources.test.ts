import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type Account,
  APP_ACCESS_MS,
  APP_REFRESH_MS,
  type DirectoryPatient,
  memoryAppSessions,
  type PanelMemoryStore,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashAppToken } from "./authenticate.js";
import { V1_OPERATIONS } from "./registry.js";
import { v1Route } from "./router.js";
import type { ConnectionsDeps } from "./routes/connections.js";
import type { V1Dependencies } from "./types.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const ORIGIN = "https://panel.example";
const cookie = { cookie: "s=ok", origin: ORIGIN };
const ACCESS = "a".repeat(43);
const ID = "65a1b2c3d4e5f6a7b8c9d0e1";
const BIZ = "c00000000000000000001";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

const ana: DirectoryPatient = {
  id: ID,
  alias: "Ana",
  phone: "5512345678",
  consent: true,
  reminders: true,
};

const account: Account = {
  operatorId: "op-1",
  phone: "5512345678",
  status: "activa",
  businessId: BIZ,
  profile: {
    name: "Ana",
    clinic: "Nutri Ana",
    priceMinor: 65_000,
    depositMinor: 0,
    clabe: "002010077777777771",
    holder: "Ana López",
  },
  channel: "en-corto",
  bank: { status: "activa" },
  createdAt: NOW.toISOString(),
};

function resources() {
  const opened: string[] = [];
  const savePatient = vi.fn(async () => undefined);
  const memory: PanelMemoryStore = {
    recall: vi.fn(async () => [
      {
        id: "0123456789abcdef",
        subject: "Ana",
        fact: "Cobra 500",
        approvedAt: NOW.toISOString(),
      } as never,
    ]),
    forget: vi.fn(async (id: string) => id === "0123456789abcdef"),
  };
  const connections = {
    list: vi.fn(async () => []),
    disconnect: vi.fn(async () => "closing" as const),
  };
  const updateProfile = vi.fn(async () => account);
  const deps: Partial<V1Dependencies> = {
    patients: {
      open: async (businessId) => {
        opened.push(businessId);
        return {
          store: { savePatient },
          directory: {
            page: async ({ after }) =>
              after && after !== ID ? null : { items: [ana], next: null },
            byId: async (id) => (id === ID ? ana : null),
            idsByPhone: async () => new Map([[ana.phone, ID]]),
            history: async () => ({
              charges: [],
              verifiedPayments: 0,
              missed: 0,
            }),
          },
        };
      },
    },
    payments: {
      open: async (businessId) => {
        opened.push(businessId);
        return {
          verified: async () => [
            {
              chargeId: "aaaaaaaaaaaaaaaa",
              alias: "Ana",
              amountMinor: 1000,
              concept: "Consulta",
              verifiedAt: NOW.toISOString(),
            },
          ],
        };
      },
    },
    me: {
      accounts: {
        get: async () => account,
        clabeInUse: async () => false,
        updateProfile,
      },
    },
    memory: { open: async () => memory },
    connections: {
      open: async () => connections,
    } satisfies ConnectionsDeps,
  };
  return { deps, opened, savePatient, memory, connections, updateProfile };
}

async function fixture(extra: Partial<V1Dependencies>) {
  const appSessions = memoryAppSessions();
  await appSessions.open({
    operatorId: "op-1",
    phone: "5512345678",
    scope: "operator",
    accessHash: hashAppToken(ACCESS),
    refreshHash: hashAppToken(`${ACCESS}r`),
    now: NOW,
    accessExpiresAt: new Date(NOW.getTime() + APP_ACCESS_MS),
    refreshExpiresAt: new Date(NOW.getTime() + APP_REFRESH_MS),
  });
  const route = v1Route(
    {
      appSessions,
      operators: {
        resolve: async (id) =>
          id === "op-1" ? { businessId: BIZ, phone: "5512345678" } : null,
      },
      ...extra,
    },
    V1_OPERATIONS,
    { iso: () => NOW.toISOString(), date: () => NOW },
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
const json = (body: unknown, headers: Record<string, string> = bearer) => ({
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("v1 pacientes, pagos, perfil, memoria y conexiones", () => {
  it("responde 501 sin las deps de cada recurso", async () => {
    const call = await fixture({});
    for (const path of [
      "/v1/patients",
      "/v1/payments",
      "/v1/me",
      "/v1/memory",
      "/v1/connections",
    ])
      expect((await call(path, { headers: bearer })).status).toBe(501);
  });

  it("pacientes: lista, detalle por id opaco y alta", async () => {
    const r = resources();
    const call = await fixture(r.deps);
    const list = await call("/v1/patients?q=ana&limit=10", { headers: bearer });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ items: [ana], nextCursor: null });
    // El consultorio sale del registro, no del cliente.
    expect(r.opened).toEqual([BIZ]);
    expect(
      (await call("/v1/patients?cursor=5512345678", { headers: bearer }))
        .status,
    ).toBe(400);
    expect(
      (await call("/v1/patients?limit=0", { headers: bearer })).status,
    ).toBe(400);
    const detail = await call(`/v1/patients/${ID}`, { headers: bearer });
    expect(await detail.json()).toMatchObject({
      id: ID,
      charges: [],
      stats: { verifiedPayments: 0, missed: 0 },
    });
    expect(
      (await call("/v1/patients/5512345678", { headers: bearer })).status,
    ).toBe(404);
    const created = await call("/v1/patients", {
      method: "POST",
      ...json({
        patients: [{ alias: "Luis", phone: "5587654321", consent: true }],
      }),
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toEqual({ saved: 1, skipped: 0 });
    const bad = await call("/v1/patients", {
      method: "POST",
      ...json({ patients: [{ alias: "Luis", phone: "55", consent: true }] }),
    });
    expect(bad.status).toBe(422);
    expect(r.savePatient).toHaveBeenCalledTimes(1);
  });

  it("pagos: solo verificados, con filtros validados", async () => {
    const call = await fixture(resources().deps);
    const res = await call("/v1/payments?from=2026-12-01&to=2026-12-14", {
      headers: bearer,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      items: [{ chargeId: "aaaaaaaaaaaaaaaa", verifiedAt: NOW.toISOString() }],
      nextCursor: null,
    });
    expect(
      (await call("/v1/payments?from=ayer", { headers: bearer })).status,
    ).toBe(400);
  });

  it("perfil: CLABE enmascarada y PATCH validado", async () => {
    const r = resources();
    const call = await fixture(r.deps);
    const me = await (await call("/v1/me", { headers: bearer })).json();
    expect(me).toMatchObject({
      operatorId: "op-1",
      businessId: BIZ,
      profile: { clabeMasked: "•••• 7771" },
      bank: { status: "activa" },
    });
    expect(JSON.stringify(me)).not.toContain("002010077777777771");
    const bad = await call("/v1/me", {
      method: "PATCH",
      ...json({ clabe: "002010077777777772" }),
    });
    expect(bad.status).toBe(422);
    expect(r.updateProfile).not.toHaveBeenCalled();
    const ok = await call("/v1/me", {
      method: "PATCH",
      ...json({ clabe: "012180015555555550" }),
    });
    expect(ok.status).toBe(200);
    expect(r.updateProfile).toHaveBeenCalledWith(
      "op-1",
      { clabe: "002010077777777771", holder: "Ana López" },
      expect.objectContaining({ clabe: "012180015555555550" }),
      true,
      NOW,
    );
  });

  it("aviso de citas sin confirmar: GET y PATCH /v1/me (D30)", async () => {
    const r = resources();
    let settings: NonNullable<Account["settings"]> = {};
    const setUnconfirmedAlert = vi.fn(
      async (_id: string, hours: 0 | 1 | 2 | 3) => {
        settings = { ...settings, unconfirmedAlertHours: hours };
        return true;
      },
    );
    r.deps.me = {
      accounts: {
        get: async () => ({ ...account, settings }),
        clabeInUse: async () => false,
        updateProfile: r.updateProfile,
        setUnconfirmedAlert,
      },
    };
    const call = await fixture(r.deps);
    const me = async () =>
      (await (await call("/v1/me", { headers: bearer })).json()) as {
        unconfirmedAlertHours: number;
      };
    // Sin decidir: apagado.
    expect((await me()).unconfirmedAlertHours).toBe(0);
    const on = await call("/v1/me", {
      method: "PATCH",
      ...json({ unconfirmedAlertHours: 3 }),
    });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ unconfirmedAlertHours: 3 });
    expect(setUnconfirmedAlert).toHaveBeenCalledWith("op-1", 3, NOW);
    // Solo el ajuste: el perfil no se reescribe.
    expect(r.updateProfile).not.toHaveBeenCalled();
    expect((await me()).unconfirmedAlertHours).toBe(3);
    for (const bad of [4, -1, 1.5, "2", null]) {
      const res = await call("/v1/me", {
        method: "PATCH",
        ...json({ unconfirmedAlertHours: bad }),
      });
      expect(res.status).toBe(422);
    }
    // Junto con el perfil: los dos cambios.
    const both = await call("/v1/me", {
      method: "PATCH",
      ...json({ name: "Ana María", unconfirmedAlertHours: 0 }),
    });
    expect(both.status).toBe(200);
    expect(r.updateProfile).toHaveBeenCalledTimes(1);
    expect((await me()).unconfirmedAlertHours).toBe(0);
  });

  it("memoria: lista y olvida con auditoría de quién", async () => {
    const r = resources();
    const call = await fixture(r.deps);
    expect(
      await (await call("/v1/memory", { headers: bearer })).json(),
    ).toMatchObject({ available: true, items: [{ id: "0123456789abcdef" }] });
    const gone = await call("/v1/memory/0123456789abcdef", {
      method: "DELETE",
      headers: bearer,
    });
    expect(gone.status).toBe(204);
    expect(r.memory.forget).toHaveBeenCalledWith(
      "0123456789abcdef",
      "op-1",
      NOW,
    );
    for (const id of ["ffffffffffffffff", "no-es-id"])
      expect(
        (await call(`/v1/memory/${id}`, { method: "DELETE", headers: bearer }))
          .status,
      ).toBe(404);
  });

  it("conexiones: con bearer lista y desconecta; sin `app`, conectar es 501", async () => {
    const r = resources();
    const call = await fixture(r.deps);
    expect(
      await (await call("/v1/connections", { headers: bearer })).json(),
    ).toEqual({ available: true, items: [] });
    const connect = await call("/v1/connections/google-calendar/connect", {
      method: "POST",
      headers: bearer,
    });
    expect(connect.status).toBe(501);
    const off = await call("/v1/connections/google-calendar/disconnect", {
      method: "POST",
      headers: bearer,
    });
    expect(off.status).toBe(202);
    expect(await off.json()).toEqual({ state: "closing" });
    expect(
      (
        await call("/v1/connections/dropbox/disconnect", {
          method: "POST",
          headers: bearer,
        })
      ).status,
    ).toBe(404);
  });

  it("la cookie del panel ya no autentica nada (D19)", async () => {
    const r = resources();
    const call = await fixture(r.deps);
    for (const path of ["/v1/me", "/v1/connections"])
      expect((await call(path, { headers: cookie })).status).toBe(401);
  });
});
