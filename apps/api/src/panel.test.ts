import type { AddressInfo } from "node:net";
import type {
  BusinessAuthStore,
  PanelConnection,
  PanelMemoryStore,
  PanelStore,
} from "@encorto/application";
import type { Charge } from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExchangeGate } from "./business-access.js";
import { createApi } from "./index.js";
import { panelScript } from "./panel-page.js";

const at = "2026-12-07T12:00:00.000Z";
const origin = "https://empresa.example";
const loginBinding = Buffer.alloc(32, 7).toString("base64url");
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
async function panelFixture(
  charges: Charge[] = [],
  options: { connections?: boolean; memory?: boolean } = {},
) {
  const sessions = new Map<string, string>();
  const auth = {
    reserveExchange: vi.fn(async () => 0),
    session: vi.fn(async (hash: string) =>
      sessions.has(hash) ? { operatorId: sessions.get(hash) as string } : null,
    ),
    // Entrar con Google abre la sesión con el mismo almacén (ADR 0020).
    openSignupSession: vi.fn(async (operatorId: string, hash: string) => {
      sessions.set(hash, operatorId);
      return true;
    }),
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
  let connection: PanelConnection = {
    provider: "google-calendar",
    name: "Google Calendar",
    state: "disconnected",
  };
  const connections = {
    list: vi.fn(async () => [connection]),
    connect: vi.fn(async () =>
      connection.state === "active"
        ? ("connected" as const)
        : {
            url: "https://accounts.google.com/o/oauth2/v2/auth?state=s",
            binding: "b".repeat(43),
          },
    ),
    disconnect: vi.fn(async () => {
      if (connection.state !== "active") return "none" as const;
      connection = { ...connection, state: "closing" };
      return "closing" as const;
    }),
  };
  const setConnection = (next: Partial<PanelConnection>) => {
    connection = { ...connection, ...next };
  };
  const memory = {
    recall: vi.fn(async () => [
      {
        id: "0123456789abcdef",
        subject: "Ana",
        fact: "cobra 550 por consulta",
        approvedBy: "operator-1",
        approvedAt: at,
      },
    ]),
    forget: vi.fn(async (id: string) => id === "0123456789abcdef"),
  } satisfies PanelMemoryStore;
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
    webLogin: {
      start: async () => ({
        url: "https://accounts.google.com/o/oauth2/v2/auth?state=s",
        binding: loginBinding,
      }),
      complete: async () => ({
        kind: "session",
        operatorId: "operator-1",
        identity: "sub-1",
      }),
      owner: async () => "operator-1",
    },
    ...(options.connections === false ? {} : { panelConnections: connections }),
    ...(options.memory === false ? {} : { memory }),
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
    const response = await request(
      `/login/callback?state=${loginBinding}&code=abc`,
      {
        redirect: "manual",
        headers: { cookie: `__Host-encorto-login=${loginBinding}` },
      },
    );
    expect(response.status).toBe(303);
    return (
      response.headers
        .getSetCookie()
        .find((c) => c.startsWith("__Host-yacayo-business"))
        ?.split(";")[0] ?? ""
    );
  };
  return {
    request,
    post,
    login,
    store,
    connections,
    setConnection,
    memory,
    auth,
  };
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

  it("conexiones y memoria exigen sesión y mismo origen antes de cualquier efecto", async () => {
    const api = await panelFixture();
    for (const path of ["/panel/api/conexiones", "/panel/api/memoria"])
      expect((await api.request(path)).status).toBe(401);
    const cookie = await api.login();
    const calls = [
      ["/panel/api/conexiones/conectar", { provider: "google-calendar" }],
      ["/panel/api/conexiones/desconectar", { provider: "google-calendar" }],
      ["/panel/api/memoria/olvidar", { id: "0123456789abcdef" }],
    ] as const;
    for (const [path, body] of calls) {
      expect((await api.post(path, body)).status).toBe(401);
      expect(
        (await api.post(path, body, { cookie, origin: "https://otro.example" }))
          .status,
      ).toBe(403);
    }
    expect(api.connections.connect).not.toHaveBeenCalled();
    expect(api.connections.disconnect).not.toHaveBeenCalled();
    expect(api.memory.forget).not.toHaveBeenCalled();
  });

  it("lista la conexión y conecta desde la sesión con cookie de vínculo", async () => {
    const api = await panelFixture();
    const cookie = await api.login();
    const list = await api.request("/panel/api/conexiones", {
      headers: { cookie },
    });
    expect(await list.json()).toEqual({
      available: true,
      connections: [
        {
          provider: "google-calendar",
          name: "Google Calendar",
          state: "disconnected",
        },
      ],
    });
    for (const body of [
      { provider: "github" },
      { provider: "google-calendar", extra: 1 },
      ["google-calendar"],
    ])
      expect(
        (await api.post("/panel/api/conexiones/conectar", body, { cookie }))
          .status,
      ).toBe(400);
    const big = await api.post(
      "/panel/api/conexiones/conectar",
      { provider: "x".repeat(400) },
      { cookie },
    );
    expect(big.status).toBe(413);
    const started = await api.post(
      "/panel/api/conexiones/conectar",
      { provider: "google-calendar" },
      { cookie },
    );
    expect(started.status).toBe(200);
    expect(((await started.json()) as { url: string }).url).toMatch(
      /^https:\/\/accounts\.google\.com\//,
    );
    const binding = started.headers.get("set-cookie") ?? "";
    expect(binding).toMatch(/^__Host-encorto-oauth=b{43};/);
    expect(binding).toContain("HttpOnly");
    expect(binding).toContain("SameSite=Lax");
    expect(api.connections.connect).toHaveBeenCalledWith(
      "google-calendar",
      "operator-1",
      expect.any(Date),
    );
    // Ya activa: no se reemplaza sin desconectar primero.
    api.setConnection({ state: "active", account: "agenda@e.example" });
    const again = await api.post(
      "/panel/api/conexiones/conectar",
      { provider: "google-calendar" },
      { cookie },
    );
    expect(again.status).toBe(409);
    expect(again.headers.get("set-cookie")).toBeNull();
  });

  it("desconectar solo encola y queda «desconectando» hasta el worker", async () => {
    const api = await panelFixture();
    const cookie = await api.login();
    api.setConnection({ state: "active", account: "agenda@e.example" });
    const queued = await api.post(
      "/panel/api/conexiones/desconectar",
      { provider: "google-calendar" },
      { cookie },
    );
    expect(queued.status).toBe(202);
    expect(await queued.json()).toEqual({ state: "closing" });
    const list = (await (
      await api.request("/panel/api/conexiones", { headers: { cookie } })
    ).json()) as { connections: PanelConnection[] };
    expect(list.connections[0]?.state).toBe("closing");
    const twice = await api.post(
      "/panel/api/conexiones/desconectar",
      { provider: "google-calendar" },
      { cookie },
    );
    expect(twice.status).toBe(409);
  });

  it("si la sesión vence mientras llega el cuerpo, no hay efecto", async () => {
    const api = await panelFixture();
    const cookie = await api.login();
    api.setConnection({ state: "active" });
    const session = vi.mocked(api.auth.session);
    const real = session.getMockImplementation();
    session.mockImplementationOnce(real ?? (async () => null));
    session.mockImplementationOnce(async () => null);
    const response = await api.post(
      "/panel/api/conexiones/desconectar",
      { provider: "google-calendar" },
      { cookie },
    );
    expect(response.status).toBe(401);
    expect(api.connections.disconnect).not.toHaveBeenCalled();
  });

  it("lista la memoria y olvida un hecho con auditoría de quién", async () => {
    const api = await panelFixture();
    const cookie = await api.login();
    const list = await api.request("/panel/api/memoria", {
      headers: { cookie },
    });
    expect(await list.json()).toEqual({
      available: true,
      facts: [
        {
          id: "0123456789abcdef",
          subject: "Ana",
          fact: "cobra 550 por consulta",
          approvedAt: at,
        },
      ],
    });
    const bad = await api.post(
      "/panel/api/memoria/olvidar",
      { id: "../../x" },
      { cookie },
    );
    expect(bad.status).toBe(400);
    const missing = await api.post(
      "/panel/api/memoria/olvidar",
      { id: "ffffffffffffffff" },
      { cookie },
    );
    expect(missing.status).toBe(404);
    const done = await api.post(
      "/panel/api/memoria/olvidar",
      { id: "0123456789abcdef" },
      { cookie },
    );
    expect(done.status).toBe(200);
    expect(api.memory.forget).toHaveBeenLastCalledWith(
      "0123456789abcdef",
      "operator-1",
      expect.any(Date),
    );
  });

  it("sin conexiones configuradas la pestaña lo dice y no conecta", async () => {
    const api = await panelFixture([], { connections: false, memory: false });
    const cookie = await api.login();
    const list = await api.request("/panel/api/conexiones", {
      headers: { cookie },
    });
    expect(await list.json()).toEqual({ available: false, connections: [] });
    expect(
      (
        await api.post(
          "/panel/api/conexiones/conectar",
          { provider: "google-calendar" },
          { cookie },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api.post(
          "/panel/api/memoria/olvidar",
          { id: "0123456789abcdef" },
          { cookie },
        )
      ).status,
    ).toBe(404);
  });

  it("si Google no confirmó la revocación, la lista y el script lo avisan", async () => {
    const api = await panelFixture();
    const cookie = await api.login();
    api.setConnection({
      state: "disconnected",
      account: "agenda@e.example",
      revokeUnconfirmed: true,
    });
    const list = (await (
      await api.request("/panel/api/conexiones", { headers: { cookie } })
    ).json()) as { connections: PanelConnection[] };
    expect(list.connections[0]).toMatchObject({
      state: "disconnected",
      revokeUnconfirmed: true,
    });
    expect(panelScript).toContain("revokeUnconfirmed");
    expect(panelScript).toContain("Google no confirmó la revocación");
    expect(panelScript).toContain("Quita el acceso de En Corto");
  });

  it("sin memoria disponible el panel sigue y la pestaña la marca no disponible", async () => {
    const api = await panelFixture([], { memory: false });
    const cookie = await api.login();
    const memory = await api.request("/panel/api/memoria", {
      headers: { cookie },
    });
    expect(await memory.json()).toEqual({ available: false, facts: [] });
    const list = await api.request("/panel/api/conexiones", {
      headers: { cookie },
    });
    expect(((await list.json()) as { available: boolean }).available).toBe(
      true,
    );
  });

  it("el script del panel no usa innerHTML ni eval", () => {
    expect(panelScript).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/,
    );
  });
});
