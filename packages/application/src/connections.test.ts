import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { type AssistantStore, type Planner, planFromMessage } from "./index.js";
import {
  type ConnectionStore,
  type OAuthProvider,
  type StoredConnection,
  type TokenCipher,
  accessToken,
  completeConnection,
  connectionAad,
  disconnect,
  requestConnection,
  startConnection,
} from "./index.js";
import { parseOperation } from "./index.js";
import type { ChatTask } from "./index.js";
import type { PaymentGateway, PaymentStore } from "./index.js";

const now = new Date("2026-12-09T15:00:00Z");
const later = (ms: number) => new Date(now.getTime() + ms);

function memoryStore() {
  type Req = {
    tokenHash: string;
    operatorId: string;
    provider: "google-calendar";
    status: "issued" | "started" | "done";
    expiresAt: Date;
    stateHash?: string;
    bindingHash?: string;
    verifier?: string;
  };
  const requests: Req[] = [];
  let connection: StoredConnection | null = null;
  const store: ConnectionStore = {
    async issue(r) {
      requests.push({ ...r, status: "issued" });
    },
    async start(tokenHash, operatorId, pending, at) {
      const r = requests.find(
        (x) =>
          x.tokenHash === tokenHash &&
          x.operatorId === operatorId &&
          x.status === "issued" &&
          x.expiresAt > at,
      );
      if (!r) return null;
      Object.assign(r, pending, { status: "started" });
      return { provider: r.provider };
    },
    async complete(stateHash, bindingHash, at) {
      const r = requests.find(
        (x) =>
          x.stateHash === stateHash &&
          x.bindingHash === bindingHash &&
          x.status === "started" &&
          x.expiresAt > at,
      );
      if (!r?.verifier) return null;
      const verifier = r.verifier;
      r.status = "done";
      Object.assign(r, { verifier: "" });
      return { operatorId: r.operatorId, provider: r.provider, verifier };
    },
    async save(c) {
      connection = c;
    },
    async get() {
      return connection;
    },
    async rotate(_p, refreshToken) {
      if (connection) connection = { ...connection, refreshToken };
    },
    async close(_p, status) {
      if (connection?.status !== "active") return false;
      const { refreshToken: _, ...rest } = connection;
      connection = { ...rest, status };
      return true;
    },
    async list() {
      return connection ? [connection] : [];
    },
  };
  return { store, requests, connection: () => connection };
}

// Cifrado de prueba que respeta AAD: otro negocio no puede abrirlo.
const cipher: TokenCipher = {
  async seal(plaintext, aad) {
    return {
      ciphertext: Buffer.from(JSON.stringify([aad, plaintext])).toString(
        "base64",
      ),
      key: "test",
    };
  },
  async open(sealed, aad) {
    const [bound, plaintext] = JSON.parse(
      Buffer.from(sealed.ciphertext, "base64").toString(),
    );
    if (bound !== aad) throw new Error("AAD mismatch");
    return plaintext;
  },
};

function fakeGoogle(overrides: Partial<OAuthProvider> = {}) {
  const provider: OAuthProvider = {
    provider: "google-calendar",
    scopes: ["calendar.readonly"],
    authorizeUrl: vi.fn(
      ({ state, challenge }) =>
        `https://accounts.google.com/auth?state=${state}&code_challenge=${challenge}`,
    ),
    exchange: vi.fn(async () => ({
      refreshToken: "refresh-secret",
      accessToken: "access",
      scopes: ["calendar.readonly"],
    })),
    account: vi.fn(async () => "agenda@consultorio.example"),
    refresh: vi.fn(async () => ({ accessToken: "fresh" })),
    revoke: vi.fn(async () => true),
    ...overrides,
  };
  return provider;
}

const linkFrom = (text: string) => /#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? "";
const stateFrom = (url: string) => new URL(url).searchParams.get("state") ?? "";

async function connectFlow(provider = fakeGoogle()) {
  const m = memoryStore();
  const providers = new Map([[provider.provider, provider]]);
  const text = await requestConnection({
    store: m.store,
    provider: "google-calendar",
    operatorId: "op",
    origin: "https://empresa.example",
    now,
  });
  const token = linkFrom(text);
  const started = await startConnection({
    store: m.store,
    providers,
    token,
    operatorId: "op",
    now,
  });
  const complete = (state: string, binding: string, at = now) =>
    completeConnection({
      store: m.store,
      providers,
      cipher,
      businessId: "b",
      mode: "live",
      state,
      binding,
      code: "auth-code",
      hasOperator: (id) => id === "op",
      now: at,
    });
  return { m, provider, providers, text, token, started, complete };
}

describe("conectar con OAuth", () => {
  it("el enlace solo se guarda como hash y sirve una vez a la misma operadora", async () => {
    const f = await connectFlow();
    expect(f.text).toContain("https://empresa.example/conectar#");
    expect(f.m.requests[0]?.tokenHash).toBe(
      createHash("sha256").update(f.token).digest("hex"),
    );
    expect(JSON.stringify(f.m.requests)).not.toContain(f.token);
    expect(f.started?.url).toContain("code_challenge=");
    const again = await startConnection({
      store: f.m.store,
      providers: f.providers,
      token: f.token,
      operatorId: "op",
      now,
    });
    expect(again).toBeNull();
  });

  it("otra operadora o un enlace vencido no inician la conexión", async () => {
    const m = memoryStore();
    const providers = new Map([["google-calendar" as const, fakeGoogle()]]);
    const token = linkFrom(
      await requestConnection({
        store: m.store,
        provider: "google-calendar",
        operatorId: "op",
        origin: "https://e.example",
        now,
      }),
    );
    for (const [operatorId, at] of [
      ["op2", now],
      ["op", later(600_001)],
    ] as const)
      expect(
        await startConnection({
          store: m.store,
          providers,
          token,
          operatorId,
          now: at,
        }),
      ).toBeNull();
  });

  it("el regreso exige state + cookie de vínculo, guarda cifrado y no se repite", async () => {
    const f = await connectFlow();
    const state = stateFrom(f.started?.url ?? "");
    const binding = f.started?.binding ?? "";
    expect(await f.complete(state, "x".repeat(43))).toBe("rejected");
    expect(await f.complete(state, binding)).toBe("connected");
    expect(await f.complete(state, binding)).toBe("rejected");
    const saved = f.m.connection();
    expect(saved).toMatchObject({
      status: "active",
      account: "agenda@consultorio.example",
      connectedBy: "op",
    });
    expect(JSON.stringify(saved)).not.toContain("refresh-secret");
    expect(f.provider.exchange).toHaveBeenCalledTimes(1);
    const verifier = vi.mocked(f.provider.exchange).mock.calls[0]?.[1] ?? "";
    expect(
      new URL(f.started?.url ?? "").searchParams.get("code_challenge"),
    ).toBe(createHash("sha256").update(verifier).digest("base64url"));
    // Un ciphertext de otra empresa no se descifra.
    await expect(
      cipher.open(
        saved?.refreshToken ?? { ciphertext: "", key: "" },
        connectionAad("otra", "live", "google-calendar"),
      ),
    ).rejects.toThrow();
  });

  it("rechaza y revoca si el proveedor concede scopes de más", async () => {
    const provider = fakeGoogle({
      exchange: vi.fn(async () => ({
        refreshToken: "r",
        accessToken: "a",
        scopes: ["calendar.readonly", "gmail.send"],
      })),
    });
    const f = await connectFlow(provider);
    expect(
      await f.complete(
        stateFrom(f.started?.url ?? ""),
        f.started?.binding ?? "",
      ),
    ).toBe("rejected");
    expect(provider.revoke).toHaveBeenCalledWith("r");
    expect(f.m.connection()).toBeNull();
  });

  it("un token revocado por el proveedor marca la conexión como vencida", async () => {
    const provider = fakeGoogle({
      refresh: vi.fn(async () => "invalid" as const),
    });
    const f = await connectFlow(provider);
    await f.complete(stateFrom(f.started?.url ?? ""), f.started?.binding ?? "");
    const base = {
      store: f.m.store,
      provider,
      cipher,
      businessId: "b",
      mode: "live",
    };
    expect(await accessToken({ ...base, now: () => now })).toBeNull();
    expect(f.m.connection()?.status).toBe("invalid");
    expect(f.m.connection()?.refreshToken).toBeUndefined();
  });

  it("desconectar revoca ante el proveedor y borra el token", async () => {
    const f = await connectFlow();
    await f.complete(stateFrom(f.started?.url ?? ""), f.started?.binding ?? "");
    const text = await disconnect({
      store: f.m.store,
      provider: f.provider,
      cipher,
      businessId: "b",
      mode: "live",
      operatorId: "op",
      now,
    });
    expect(f.provider.revoke).toHaveBeenCalledWith("refresh-secret");
    expect(text).toContain("revocamos");
    expect(f.m.connection()).toMatchObject({ status: "revoked" });
    expect(f.m.connection()?.refreshToken).toBeUndefined();
  });

  it("parsea los comandos y rechaza proveedores desconocidos", () => {
    expect(parseOperation("Conectar calendario")).toEqual({
      kind: "connect",
      provider: "google-calendar",
    });
    expect(parseOperation("Desconectar Calendario")?.kind).toBe("disconnect");
    expect(parseOperation("Conexiones")?.kind).toBe("connections");
    expect(parseOperation("Conectar gmail")?.kind).toBe("help");
  });
});

describe("fuentes conectadas en el asistente", () => {
  it("el modelo consulta la fuente conectada como una skill más, solo lectura", async () => {
    const run = vi.fn(async () => '[{"titulo":"Ana"}]');
    const seen: string[] = [];
    const planner: Planner = async (req) => {
      expect(req.skills.map((s) => s.name)).toContain("calendario");
      seen.push(await req.runSkill("calendario", { day: "2026-12-10" }));
      return { reply: "Mañana tienes a Ana.", steps: [] };
    };
    const out = await planFromMessage({
      task: { id: "t", operatorId: "op" } as ChatTask,
      store: {} as PaymentStore,
      assistant: {
        pendingPlan: async () => [],
        conversation: async () => [],
      } as unknown as AssistantStore,
      gateway: {} as PaymentGateway,
      allowed: async () => true,
      now: () => now,
      simulated: false,
      sources: [
        {
          spec: { name: "calendario", description: "d", parameters: {} },
          run,
        },
      ],
      planner,
      text: "¿quién viene mañana?",
      origin: "text",
    });
    expect(run).toHaveBeenCalledWith({ day: "2026-12-10" });
    expect(seen[0]).toContain("Ana");
    expect(out).toBe("Mañana tienes a Ana.");
  });
});
