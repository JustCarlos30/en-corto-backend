import { describe, expect, it, vi } from "vitest";
import {
  type ConnectionCloseQueue,
  type ConnectionStore,
  type OAuthProvider,
  type PanelMemoryStore,
  type StoredConnection,
  type TokenCipher,
  accessToken,
  completeConnection,
  connectFromSession,
  forgetPanelFact,
  listPanelMemory,
  panelConnections,
  processPanelDisconnects,
  requestPanelDisconnect,
} from "./index.js";

const now = new Date("2026-12-11T15:00:00Z");

// Almacén en memoria con la misma semántica que el de Mongo.
function fakeStore() {
  type Req = {
    tokenHash: string;
    operatorId: string;
    status: string;
    expiresAt: Date;
    stateHash?: string;
    bindingHash?: string;
    verifier?: string;
  };
  const requests: Req[] = [];
  let connection: (StoredConnection & { closeBy?: string }) | null = null;
  const store: ConnectionStore & ConnectionCloseQueue = {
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
      return { provider: "google-calendar" };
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
      r.status = "done";
      return {
        operatorId: r.operatorId,
        provider: "google-calendar",
        verifier: r.verifier,
      };
    },
    async save(c) {
      connection = c;
    },
    async get() {
      return connection;
    },
    async rotate() {},
    async close(_p, status, _by, _at, outcome) {
      if (connection?.status !== "active") return false;
      const {
        refreshToken: _,
        closeBy: __,
        closing: ___,
        ...rest
      } = connection;
      connection = {
        ...rest,
        status,
        ...(outcome?.revokeConfirmed === false
          ? { revokeUnconfirmed: true }
          : {}),
      };
      return true;
    },
    async list() {
      return connection ? [connection] : [];
    },
    async requestClose(_p, by) {
      if (connection?.status !== "active") return false;
      connection = { ...connection, closing: true, closeBy: by };
      return true;
    },
    async pendingClose() {
      return connection?.status === "active" && connection.closeBy
        ? [{ provider: "google-calendar", by: connection.closeBy }]
        : [];
    },
  };
  return { store, requests, connection: () => connection };
}

const cipher: TokenCipher = {
  seal: async (plaintext, aad) => ({
    ciphertext: Buffer.from(JSON.stringify([aad, plaintext])).toString(
      "base64",
    ),
    key: "test",
  }),
  open: async (sealed, aad) => {
    const [bound, plaintext] = JSON.parse(
      Buffer.from(sealed.ciphertext, "base64").toString(),
    );
    if (bound !== aad) throw new Error("AAD mismatch");
    return plaintext;
  },
};

function fakeGoogle(): OAuthProvider {
  return {
    provider: "google-calendar",
    scopes: ["calendar.events"],
    authorizeUrl: vi.fn(
      ({ state, challenge }) =>
        `https://accounts.google.com/auth?state=${state}&code_challenge=${challenge}`,
    ),
    exchange: vi.fn(async () => ({
      refreshToken: "refresh-secret",
      accessToken: "access",
      scopes: ["calendar.events"],
    })),
    account: vi.fn(async () => "agenda@consultorio.example"),
    refresh: vi.fn(async () => ({ accessToken: "fresh" })),
    revoke: vi.fn(async () => true),
  };
}

describe("panel: conexiones", () => {
  it("muestra una fila por proveedor con su estado, sin el token", () => {
    expect(panelConnections([])).toEqual([
      {
        provider: "google-calendar",
        name: "Google Calendar",
        state: "disconnected",
      },
    ]);
    const base = {
      provider: "google-calendar" as const,
      account: "a@e.example",
      scopes: ["calendar.events"],
      connectedBy: "op",
      connectedAt: now.toISOString(),
    };
    const states = (
      [
        { ...base, status: "active" },
        { ...base, status: "active", closing: true },
        { ...base, status: "invalid" },
        { ...base, status: "revoked" },
      ] as const
    ).map((c) => panelConnections([c])[0]);
    expect(states.map((c) => c?.state)).toEqual([
      "active",
      "closing",
      "invalid",
      "disconnected",
    ]);
    expect(states[0]).toEqual({
      provider: "google-calendar",
      name: "Google Calendar",
      state: "active",
      account: "a@e.example",
      connectedAt: now.toISOString(),
    });
    expect(states[3]?.account).toBeUndefined();
  });

  it("conecta con la sesión: sin enlace de WhatsApp, con state, PKCE y vínculo", async () => {
    const m = fakeStore();
    const google = fakeGoogle();
    const providers = new Map([[google.provider, google]]);
    const started = await connectFromSession({
      store: m.store,
      providers,
      provider: "google-calendar",
      operatorId: "op",
      now,
    });
    if (!started || started === "connected") throw new Error("no inició");
    // El secreto de la solicitud nunca sale: solo se guarda su hash.
    expect(m.requests).toHaveLength(1);
    expect(m.requests[0]?.status).toBe("started");
    expect(m.requests[0]?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const url = new URL(started.url);
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    const state = url.searchParams.get("state") ?? "";
    // Sin la cookie de vínculo de este navegador, el regreso se rechaza.
    const complete = (binding: string) =>
      completeConnection({
        store: m.store,
        providers,
        cipher,
        businessId: "b",
        mode: "live",
        state,
        binding,
        code: "code",
        hasOperator: () => true,
        now,
      });
    expect(await complete("x".repeat(43))).toBe("rejected");
    expect(await complete(started.binding)).toBe("connected");
    expect(m.connection()?.status).toBe("active");
    // Con una conexión activa no se emite otra solicitud.
    expect(
      await connectFromSession({
        store: m.store,
        providers,
        provider: "google-calendar",
        operatorId: "op",
        now,
      }),
    ).toBe("connected");
    expect(m.requests).toHaveLength(1);
  });

  it("desconectar desde el panel encola; el worker revoca y borra el token", async () => {
    const m = fakeStore();
    const google = fakeGoogle();
    expect(
      await requestPanelDisconnect({
        queue: m.store,
        provider: "google-calendar",
        operatorId: "op",
        now,
      }),
    ).toBe("none");
    await m.store.save({
      provider: "google-calendar",
      account: "a@e.example",
      scopes: ["calendar.events"],
      status: "active",
      connectedBy: "op",
      connectedAt: now.toISOString(),
      refreshToken: await cipher.seal(
        "refresh-secret",
        JSON.stringify(["encorto.oauth.v1", "b", "live", "google-calendar"]),
      ),
    });
    expect(
      await requestPanelDisconnect({
        queue: m.store,
        provider: "google-calendar",
        operatorId: "op-2",
        now,
      }),
    ).toBe("closing");
    // El API no revoca: el token sigue hasta que el worker lo procesa.
    expect(google.revoke).not.toHaveBeenCalled();
    expect(m.connection()?.refreshToken).toBeDefined();
    expect(panelConnections(await m.store.list())[0]?.state).toBe("closing");
    const deps = {
      queue: m.store,
      store: m.store,
      provider: google,
      cipher,
      businessId: "b",
      mode: "live",
      now: () => now,
    };
    expect(await processPanelDisconnects(deps)).toBe(1);
    expect(google.revoke).toHaveBeenCalledWith("refresh-secret");
    expect(m.connection()?.status).toBe("revoked");
    expect(m.connection()?.refreshToken).toBeUndefined();
    expect(await processPanelDisconnects(deps)).toBe(0);
    expect(panelConnections(await m.store.list())[0]).toEqual({
      provider: "google-calendar",
      name: "Google Calendar",
      state: "disconnected",
    });
  });

  // Regresión: con la desconexión pedida, el token ya no se usa aunque el
  // worker todavía no la haya procesado.
  it("una conexión marcada para desconectar no entrega access token", async () => {
    const m = fakeStore();
    const google = fakeGoogle();
    await m.store.save({
      provider: "google-calendar",
      account: "a@e.example",
      scopes: ["calendar.events"],
      status: "active",
      connectedBy: "op",
      connectedAt: now.toISOString(),
      refreshToken: await cipher.seal(
        "refresh-secret",
        JSON.stringify(["encorto.oauth.v1", "b", "live", "google-calendar"]),
      ),
    });
    const deps = {
      store: m.store,
      provider: google,
      cipher,
      businessId: "b",
      mode: "live",
      now: () => now,
    };
    expect(await accessToken(deps)).toBe("fresh");
    await requestPanelDisconnect({
      queue: m.store,
      provider: "google-calendar",
      operatorId: "op",
      now,
    });
    vi.mocked(google.refresh).mockClear();
    expect(await accessToken(deps)).toBeNull();
    expect(google.refresh).not.toHaveBeenCalled();
  });

  // Regresión: si Google no confirma la revocación, el panel lo dice y pide
  // quitar el acceso a mano.
  it("si Google no confirma la revocación, el panel lo avisa", async () => {
    const m = fakeStore();
    const google = fakeGoogle();
    vi.mocked(google.revoke).mockResolvedValue(false);
    await m.store.save({
      provider: "google-calendar",
      account: "a@e.example",
      scopes: ["calendar.events"],
      status: "active",
      connectedBy: "op",
      connectedAt: now.toISOString(),
      refreshToken: await cipher.seal(
        "refresh-secret",
        JSON.stringify(["encorto.oauth.v1", "b", "live", "google-calendar"]),
      ),
    });
    await requestPanelDisconnect({
      queue: m.store,
      provider: "google-calendar",
      operatorId: "op",
      now,
    });
    expect(
      await processPanelDisconnects({
        queue: m.store,
        store: m.store,
        provider: google,
        cipher,
        businessId: "b",
        mode: "live",
        now: () => now,
      }),
    ).toBe(1);
    expect(m.connection()?.status).toBe("revoked");
    expect(m.connection()?.refreshToken).toBeUndefined();
    expect(panelConnections(await m.store.list())[0]).toEqual({
      provider: "google-calendar",
      name: "Google Calendar",
      state: "disconnected",
      account: "a@e.example",
      revokeUnconfirmed: true,
    });
  });
});

describe("panel: memoria", () => {
  const store = () =>
    ({
      recall: vi.fn(async () => [
        {
          id: "0123456789abcdef",
          subject: "Ana",
          fact: "550 por consulta",
          approvedBy: "op",
          approvedAt: now.toISOString(),
        },
      ]),
      forget: vi.fn(async (id: string) => id === "0123456789abcdef"),
    }) satisfies PanelMemoryStore;

  it("lista los hechos activos sin exponer quién los aprobó", async () => {
    expect(await listPanelMemory(store())).toEqual([
      {
        id: "0123456789abcdef",
        subject: "Ana",
        fact: "550 por consulta",
        approvedAt: now.toISOString(),
      },
    ]);
  });

  it("olvida solo IDs válidos y registra quién", async () => {
    const s = store();
    expect(await forgetPanelFact(s, "nope", "op", now)).toBe("invalid");
    expect(await forgetPanelFact(s, { $ne: 1 }, "op", now)).toBe("invalid");
    expect(s.forget).not.toHaveBeenCalled();
    expect(await forgetPanelFact(s, "ffffffffffffffff", "op", now)).toBe(
      "missing",
    );
    expect(await forgetPanelFact(s, "0123456789abcdef", "op", now)).toBe(
      "forgotten",
    );
    expect(s.forget).toHaveBeenLastCalledWith("0123456789abcdef", "op", now);
  });
});
