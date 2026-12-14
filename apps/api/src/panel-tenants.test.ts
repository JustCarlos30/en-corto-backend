import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import type {
  BusinessAuthStore,
  PanelStore,
  Patient,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExchangeGate } from "./business-access.js";
import type { PanelTenant } from "./http/types.js";
import { createApi } from "./index.js";
import { panelPage, panelScript } from "./panel-page.js";
import { createPanelTenants } from "./panel-tenants.js";

const at = "2026-12-07T12:00:00.000Z";
const origin = "https://empresa.example";
const binding = Buffer.alloc(32, 4).toString("base64url");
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

/** Un consultorio en memoria: sus pacientes, conexiones y memoria. */
function clinic(name: string) {
  const patients: Patient[] = [
    { alias: name, phone: "5512345678", consent: true, reminders: true },
  ];
  const store = {
    allPatients: vi.fn(async () => [...patients]),
    savePatient: vi.fn(async (p: Patient) => {
      patients.push(p);
    }),
    list: vi.fn(async () => []),
  } satisfies PanelStore;
  const connections = {
    list: vi.fn(async () => [
      {
        provider: "google-calendar" as const,
        name: "Google Calendar",
        state: "active" as const,
        account: `${name}@agenda.example`,
      },
    ]),
    connect: vi.fn(async () => "connected" as const),
    disconnect: vi.fn(async () => "closing" as const),
  };
  const memory = {
    recall: vi.fn(async () => [
      {
        id: "0123456789abcdef",
        subject: name,
        fact: "dato de este consultorio",
        approvedBy: "x",
        approvedAt: at,
      },
    ]),
    forget: vi.fn(async () => true),
  };
  return { tenant: { store, connections, memory }, patients };
}

describe("createPanelTenants", () => {
  it("fixed operators see the platform; each account only its own clinic, opened once", async () => {
    const platform = clinic("plataforma").tenant;
    const own = clinic("cuenta").tenant;
    const open = vi.fn(async () => own);
    const tenants = createPanelTenants({
      platform,
      platformBusinessId: "plataforma",
      has: (id) => ["fija", "cuenta", "huerfana"].includes(id),
      businessOf: (id) =>
        id === "cuenta"
          ? "c0123456789abcdef0123"
          : id === "huerfana"
            ? "plataforma"
            : undefined,
      open,
    });
    expect(await tenants("fija")).toBe(platform);
    expect(await tenants("huerfana")).toBe(platform);
    expect(await tenants("cuenta")).toBe(own);
    expect(await tenants("cuenta")).toBe(own);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("c0123456789abcdef0123");
    expect(await tenants("desconocida")).toBeNull();
  });

  it("retries a clinic whose stores failed to open", async () => {
    const own = clinic("cuenta").tenant;
    const open = vi
      .fn<() => Promise<PanelTenant>>()
      .mockRejectedValueOnce(new Error("mongo"))
      .mockResolvedValue(own);
    const tenants = createPanelTenants({
      platform: clinic("p").tenant,
      platformBusinessId: "p",
      has: () => true,
      businessOf: () => "c0123456789abcdef0123",
      open,
    });
    await expect(tenants("cuenta")).rejects.toThrow("mongo");
    expect(await tenants("cuenta")).toBe(own);
  });
});

describe("panel por consultorio (aislamiento, ADR 0020)", () => {
  async function api() {
    const sessions = new Map<string, string>();
    const auth = {
      reserveExchange: vi.fn(async () => 0),
      session: vi.fn(async (hash: string) =>
        sessions.has(hash)
          ? { operatorId: sessions.get(hash) as string }
          : null,
      ),
      openSignupSession: vi.fn(async (operatorId: string, hash: string) => {
        sessions.set(hash, operatorId);
        return true;
      }),
      revoke: vi.fn(async () => {}),
    } as unknown as BusinessAuthStore;
    const platform = clinic("Plataforma");
    const account = clinic("Cuenta");
    let who = "fija";
    const server = createApi({
      store: {
        insert: async () => {},
        get: async () => null,
        claim: async () => null,
        finish: async () => {},
      },
      mode: "preview",
      now: () => at,
      panel: platform.tenant.store,
      panelConnections: platform.tenant.connections,
      memory: platform.tenant.memory,
      panelTenant: createPanelTenants({
        platform: platform.tenant,
        platformBusinessId: "b",
        has: (id) => id === "fija" || id === "cuenta",
        businessOf: (id) =>
          id === "cuenta" ? "c0123456789abcdef0123" : undefined,
        open: async () => account.tenant,
      }),
      webLogin: {
        start: async () => ({ url: "https://accounts.google.com/x", binding }),
        complete: async () => ({
          kind: "session",
          operatorId: who,
          identity: `sub-${who}`,
        }),
        owner: async (sub) => sub.replace(/^sub-/, ""),
      },
      business: {
        businessId: "b",
        origin,
        store: auth,
        reserveExchange: createExchangeGate(auth, "synthetic-secret", {
          perPeer: 5,
          perBusiness: 10,
        }),
        hasOperator: (id) => id === "fija" || id === "cuenta",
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
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const login = async (operatorId: string) => {
      who = operatorId;
      const response = await fetch(
        `${base}/login/callback?state=${binding}&code=abc`,
        {
          redirect: "manual",
          headers: { cookie: `__Host-encorto-login=${binding}` },
        },
      );
      return (
        response.headers
          .getSetCookie()
          .find((c) => c.startsWith("__Host-yacayo-business"))
          ?.split(";")[0] ?? ""
      );
    };
    const get = async (path: string, cookie: string) =>
      (await fetch(base + path, { headers: { cookie } })).json();
    const post = (path: string, body: unknown, cookie: string) =>
      fetch(base + path, {
        method: "POST",
        headers: { origin, "content-type": "application/json", cookie },
        body: JSON.stringify(body),
      });
    return { login, get, post, platform, account };
  }

  it("una cuenta propia ve y escribe solo en su consultorio; la fija, solo en la plataforma", async () => {
    const t = await api();
    const fija = await t.login("fija");
    const cuenta = await t.login("cuenta");
    expect(fija).not.toBe(cuenta);

    const names = async (cookie: string) =>
      (
        (await t.get("/panel/api/pacientes", cookie)) as {
          patients: { alias: string }[];
        }
      ).patients.map((p) => p.alias);
    expect(await names(fija)).toEqual(["Plataforma"]);
    expect(await names(cuenta)).toEqual(["Cuenta"]);

    const saved = await t.post(
      "/panel/api/pacientes",
      { patients: [{ alias: "Nueva", phone: "5511112222", consent: true }] },
      cuenta,
    );
    expect(saved.status).toBe(200);
    expect(t.account.patients.map((p) => p.alias)).toContain("Nueva");
    expect(t.platform.patients.map((p) => p.alias)).not.toContain("Nueva");
    expect(t.platform.tenant.store.savePatient).not.toHaveBeenCalled();

    const accounts = async (cookie: string) =>
      (
        (await t.get("/panel/api/conexiones", cookie)) as {
          connections: { account?: string }[];
        }
      ).connections.map((c) => c.account);
    expect(await accounts(fija)).toEqual(["Plataforma@agenda.example"]);
    expect(await accounts(cuenta)).toEqual(["Cuenta@agenda.example"]);

    const subjects = async (cookie: string) =>
      (
        (await t.get("/panel/api/memoria", cookie)) as {
          facts: { subject: string }[];
        }
      ).facts.map((f) => f.subject);
    expect(await subjects(fija)).toEqual(["Plataforma"]);
    expect(await subjects(cuenta)).toEqual(["Cuenta"]);

    const off = await t.post(
      "/panel/api/conexiones/desconectar",
      { provider: "google-calendar" },
      cuenta,
    );
    expect(off.status).toBe(202);
    expect(t.account.tenant.connections.disconnect).toHaveBeenCalledWith(
      "google-calendar",
      "cuenta",
      new Date(at),
    );
    expect(t.platform.tenant.connections.disconnect).not.toHaveBeenCalled();

    await t.post(
      "/panel/api/memoria/olvidar",
      { id: "0123456789abcdef" },
      fija,
    );
    expect(t.platform.tenant.memory.forget).toHaveBeenCalled();
    expect(t.account.tenant.memory.forget).not.toHaveBeenCalled();
  });
});

describe("panel sin sesión: Entrar con Google", () => {
  it("la página trae el botón y la guía para vincular, sin HTML en línea", () => {
    const page = panelPage();
    expect(page).toContain('id="google"');
    expect(page).toContain("Entrar con Google");
    expect(page).toContain("Vincular Google");
    expect(page).not.toMatch(/<script>|\son[a-z]+=|style=/i);
    expect(panelScript).not.toMatch(/innerHTML|outerHTML|eval\(|new Function/);
  });

  async function boot(hash: string, me: number) {
    const listeners = new Map<string, () => unknown>();
    const elements = new Map<string, Record<string, unknown>>();
    const element = (id: string) => {
      if (!elements.has(id))
        elements.set(id, {
          hidden: true,
          textContent: "",
          value: "",
          dataset: {},
          classList: { add() {}, remove() {} },
          addEventListener: (event: string, callback: () => unknown) => {
            listeners.set(`${id}:${event}`, callback);
          },
          replaceChildren() {},
          toggleAttribute() {},
          focus() {},
        });
      return elements.get(id);
    };
    const location = {
      hash,
      pathname: "/panel",
      assign: vi.fn(),
    };
    const history = {
      replaceState: vi.fn(() => {
        location.hash = "";
      }),
    };
    const calls: [string, Record<string, unknown> | undefined][] = [];
    const fetch = vi.fn(
      async (path: string, options?: Record<string, unknown>) => {
        calls.push([path, options]);
        if (path === "/auth/me") return { ok: me === 200, status: me };
        if (path === "/login/start")
          return {
            ok: true,
            status: 200,
            json: async () => ({
              url: "https://accounts.google.com/o/oauth2/v2/auth?x=1",
            }),
          };
        return { ok: false, status: 404, json: async () => ({}) };
      },
    );
    const document = {
      addEventListener: (event: string, callback: () => unknown) => {
        listeners.set(event, callback);
      },
      getElementById: element,
      querySelectorAll: () => [],
    };
    runInNewContext(panelScript, {
      document,
      location,
      history,
      fetch,
      Intl,
      setTimeout,
      clearTimeout,
    });
    await listeners.get("DOMContentLoaded")?.();
    return { elements, listeners, location, calls, history };
  }

  it("sin sesión muestra el login y el motivo que trajo Google, y borra el fragmento", async () => {
    const page = await boot("#login=sin-vincular", 401);
    expect(page.history.replaceState).toHaveBeenCalled();
    expect(page.elements.get("login")?.hidden).toBe(false);
    expect(page.elements.get("tabs")?.hidden).toBe(true);
    expect(String(page.elements.get("status")?.textContent)).toContain(
      "Vincular Google",
    );
    await page.listeners.get("google:click")?.();
    const start = page.calls.find(([p]) => p === "/login/start");
    expect(start?.[1]).toMatchObject({ method: "POST", body: "{}" });
    expect(page.location.assign).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/v2/auth?x=1",
    );
  });

  it("un motivo desconocido en el fragmento no se muestra tal cual", async () => {
    const page = await boot("#login=<img src=x>", 401);
    expect(String(page.elements.get("status")?.textContent)).toBe(
      "Entra con la cuenta de Google que vinculaste.",
    );
  });

  it("con sesión oculta el login y abre las pestañas", async () => {
    const page = await boot("", 200);
    expect(page.elements.get("login")?.hidden).toBe(true);
    expect(page.elements.get("tabs")?.hidden).toBe(false);
  });
});
