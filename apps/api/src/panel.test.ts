import type { AddressInfo } from "node:net";
import type { BusinessAuthStore, PanelStore } from "@yacayo/application";
import type { Charge } from "@yacayo/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExchangeGate, hashToken } from "./business-access.js";
import { createApi } from "./index.js";
import { panelScript } from "./panel-page.js";

const at = "2026-12-07T12:00:00.000Z";
const origin = "https://empresa.example";
const linkToken = Buffer.alloc(32, 7).toString("base64url");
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

// Misma sesión de operadora que el portal de acceso, con un almacén falso.
async function panelFixture(charges: Charge[] = []) {
  const links = new Set([hashToken(linkToken)]);
  const sessions = new Map<string, string>();
  const auth = {
    reserveExchange: vi.fn(async () => 0),
    exchangeLink: vi.fn(async (link: string, session: string) => {
      if (!links.delete(link)) return null;
      sessions.set(session, "operator-1");
      return { operatorId: "operator-1" };
    }),
    session: vi.fn(async (hash: string) =>
      sessions.has(hash) ? { operatorId: sessions.get(hash) as string } : null,
    ),
    openSignupSession: vi.fn(async () => true),
    revoke: vi.fn(async () => {}),
  } as unknown as BusinessAuthStore;
  const store = {
    allPatients: vi.fn(async () => [
      { alias: "Ana", phone: "5512345678", consent: true, reminders: true },
    ]),
    savePatient: vi.fn(async () => {}),
    list: vi.fn(async ({ day }: { day?: string }) =>
      day === "2026-12-10" ? charges : [],
    ),
  } satisfies PanelStore;
  const server = createApi({
    store: {
      insert: async () => {},
      get: async () => null,
      claim: async () => null,
      finish: async () => {},
    },
    mode: "preview",
    now: () => at,
    panel: store,
    business: {
      businessId: "b",
      origin,
      store: auth,
      reserveExchange: createExchangeGate(auth, "synthetic-webhook-secret", {
        perPeer: 5,
        perBusiness: 10,
      }),
      hasOperator: () => true,
      decodeOperator: vi.fn(() => null),
      chat: {
        enqueue: vi.fn(async () => "queued" as const),
        claim: vi.fn(async () => null),
        authorized: vi.fn(async () => false),
        signOut: vi.fn(async () => {}),
        finish: vi.fn(async () => {}),
      },
    },
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, init: RequestInit = {}) =>
    fetch(base + path, init);
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    request(path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const login = async () => {
    const response = await post("/auth/exchange", { token: linkToken });
    expect(response.status).toBe(200);
    return response.headers.get("set-cookie")?.split(";")[0] ?? "";
  };
  return { request, post, login, store };
}

const charge = (over: Partial<Charge>): Charge => ({
  id: "abcdef0123456789",
  operatorId: "operator-1",
  patient: {
    alias: "Ana",
    phone: "5512345678",
    consent: true,
    reminders: true,
  },
  amountMinor: 55000,
  concept: "Consulta",
  appointmentAt: "2026-12-10T10:00:00-06:00",
  createdAt: "2026-12-07T12:00:00.000Z",
  draftExpiresAt: "2026-12-07T12:10:00.000Z",
  status: "pending",
  attendance: "scheduled",
  ...over,
});

describe("panel web", () => {
  it("sirve la página con CSP estricta y sin sesión no entrega datos", async () => {
    const api = await panelFixture();
    const page = await api.request("/panel");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    expect((await api.request("/panel/api/pacientes")).status).toBe(401);
    expect((await api.request("/panel/api/agenda?day=2026-12-10")).status).toBe(
      401,
    );
    expect(api.store.allPatients).not.toHaveBeenCalled();
  });

  it("lista, guarda e importa pacientes solo con sesión y mismo origen", async () => {
    const api = await panelFixture();
    const cookie = await api.login();
    const list = await api.request("/panel/api/pacientes", {
      headers: { cookie },
    });
    expect(await list.json()).toEqual({
      patients: [{ alias: "Ana", phone: "5512345678", consent: true }],
    });
    const rows = [
      { alias: " Luis  Peña ", phone: "+52 1 348 133 2885", consent: true },
      { alias: "Eva", phone: "55-1111-2222", consent: false },
    ];
    const foreign = await api.post(
      "/panel/api/pacientes",
      { patients: rows },
      { cookie, origin: "https://otro.example" },
    );
    expect(foreign.status).toBe(403);
    const saved = await api.post(
      "/panel/api/pacientes",
      { patients: rows },
      { cookie },
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ saved: 2 });
    expect(api.store.savePatient).toHaveBeenCalledWith(
      {
        alias: "Luis Peña",
        phone: "3481332885",
        consent: true,
        reminders: true,
      },
      "operator-1",
      expect.any(Date),
    );
  });

  it("si una fila es inválida no guarda ninguna y dice cuál", async () => {
    const api = await panelFixture();
    const cookie = await api.login();
    const response = await api.post(
      "/panel/api/pacientes",
      {
        patients: [
          { alias: "Ana", phone: "5512345678", consent: true },
          { alias: "<script>", phone: "5512345679", consent: true },
          { alias: "Luis", phone: "123", consent: true },
          { alias: "Otra Ana", phone: "55 1234 5678", consent: false },
        ],
      },
      { cookie },
    );
    expect(response.status).toBe(422);
    const { errors } = (await response.json()) as {
      errors: { row: number }[];
    };
    expect(errors.map((e) => e.row)).toEqual([2, 3, 4]);
    expect(api.store.savePatient).not.toHaveBeenCalled();
  });

  it("entrega la agenda del día con estados legibles y sin teléfono completo", async () => {
    const api = await panelFixture([
      charge({
        status: "verified",
        appointmentAt: "2026-12-10T12:00:00-06:00",
      }),
      charge({ id: "bbbbbbbbbbbbbbbb", status: "pending" }),
    ]);
    const cookie = await api.login();
    const bad = await api.request("/panel/api/agenda?day=mañana", {
      headers: { cookie },
    });
    expect(bad.status).toBe(400);
    const response = await api.request("/panel/api/agenda?day=2026-12-10", {
      headers: { cookie },
    });
    const body = (await response.json()) as {
      charges: { id: string; statusLabel: string; phoneEnd: string }[];
    };
    expect(body.charges.map((c) => [c.id, c.statusLabel])).toEqual([
      ["bbbbbbbbbbbbbbbb", "Esperando pago"],
      ["abcdef0123456789", "Pagado"],
    ]);
    expect(JSON.stringify(body)).not.toContain("5512345678");
    expect(body.charges[0]?.phoneEnd).toBe("5678");
  });

  it("el script del panel no usa innerHTML ni eval", () => {
    expect(panelScript).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/,
    );
  });
});
