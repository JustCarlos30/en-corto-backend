import type { AddressInfo } from "node:net";
import type {
  BusinessAuthStore,
  GoogleLoginResult,
  PanelStore,
  TemplateJob,
  TemplateStore,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BusinessApiAccess,
  businessSessions,
  createExchangeGate,
  hashToken,
} from "./business-access.js";
import { type ApiDependencies, createApi } from "./index.js";

const servers: ReturnType<typeof createApi>[] = [];
const at = "2026-12-07T12:00:00.000Z";
const origin = "https://empresa.example";
const linkToken = Buffer.alloc(32, 7).toString("base64url");
const state = Buffer.alloc(32, 3).toString("base64url");
const loginBinding = Buffer.alloc(32, 5).toString("base64url");
/** Código de canje que deja el callback (D19). */
const exchangeCode = Buffer.alloc(32, 8).toString("base64url");
const okLocation = `/app/#login=ok&code=${exchangeCode}`;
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

async function fixture(
  options: Partial<ApiDependencies> = {},
  withBusiness = true,
) {
  let member = true;
  const sessions = new Map<
    string,
    { operatorId: string; expiresAt: Date; identity?: string }
  >();
  /** Vinculaciones activas: sub de Google → operadora. */
  const identities = new Map<string, string>([["sub-1", "operator-1"]]);
  const auth = {
    reserveExchange: vi.fn(
      async (
        _peerKey: string,
        _now: Date,
        _limits: { perPeer: number; perBusiness: number },
      ) => 0,
    ),
    queueLogin: vi.fn(async () => "queued" as const),
    claimLogin: vi.fn(async () => null),
    issueLink: vi.fn(async () => true),
    exchangeLink: vi.fn(async () => null),
    session: vi.fn(async (hash: string, now: Date) => {
      const session = sessions.get(hash);
      return session && session.expiresAt > now
        ? {
            operatorId: session.operatorId,
            ...(session.identity ? { identity: session.identity } : {}),
          }
        : null;
    }),
    openSignupSession: vi.fn(
      async (
        operatorId: string,
        hash: string,
        _now: Date,
        expiresAt: Date,
        identity?: string,
      ) => {
        sessions.set(hash, {
          operatorId,
          expiresAt,
          ...(identity ? { identity } : {}),
        });
        return true;
      },
    ),
    revoke: vi.fn(async (hash: string) => {
      sessions.delete(hash);
    }),
  } satisfies BusinessAuthStore;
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
  const business: BusinessApiAccess = {
    businessId: "configured-business",
    origin,
    store: auth,
    reserveExchange: createExchangeGate(auth, "synthetic-webhook-secret", {
      perPeer: 2,
      perBusiness: 10,
    }),
    hasOperator: () => member,
    decodeOperator: vi.fn(() => null),
    chat: {
      enqueue: vi.fn(async () => "queued" as const),
      claim: vi.fn(async () => null),
      authorized: vi.fn(async () => false),
      signOut: vi.fn(async () => {}),
      finish: vi.fn(async () => {}),
    },
  };
  const panel = {
    allPatients: vi.fn(async () => []),
    savePatient: vi.fn(async () => {}),
    list: vi.fn(async () => []),
  } satisfies PanelStore;
  const webLogin = {
    start: vi.fn<NonNullable<ApiDependencies["webLogin"]>["start"]>(
      async () => ({
        url: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
        binding: loginBinding,
      }),
    ),
    complete: vi.fn<NonNullable<ApiDependencies["webLogin"]>["complete"]>(
      async (): Promise<GoogleLoginResult> => ({
        kind: "session",
        operatorId: "operator-1",
        identity: "sub-1",
        scope: "operator",
        client: "dashboard",
        code: exchangeCode,
      }),
    ),
    owner: vi.fn<NonNullable<ApiDependencies["webLogin"]>["owner"]>(
      async (sub) => identities.get(sub) ?? null,
    ),
  };
  const deps: ApiDependencies = {
    store,
    ...(withBusiness ? { business, panel, webLogin } : {}),
    mode: "preview",
    token: "old-bearer",
    now: () => at,
    id: () => "job-1",
    ...options,
  };
  const server = createApi(deps);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, init: RequestInit = {}) =>
    fetch(base + path, { redirect: "manual", ...init });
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
  const bindingName = (deps.business?.origin ?? origin).startsWith("https:")
    ? "__Host-encorto-login"
    : "encorto-login-preview";
  const callback = (query: string, cookie = `${bindingName}=${loginBinding}`) =>
    request(`/login/callback?${query}`, { headers: cookie ? { cookie } : {} });
  /** Entra con Google (simulado): start + callback; devuelve la cookie de sesión. */
  const login = async (headers: Record<string, string> = {}) => {
    const started = await post("/login/start", {}, headers);
    expect(started.status).toBe(200);
    const response = await callback(`state=${state}&code=abc`);
    expect(response.status).toBe(303);
    const session = response.headers
      .getSetCookie()
      .find((c) => /yacayo-business/.test(c));
    return session?.split(";")[0] ?? "";
  };
  return {
    request,
    post,
    callback,
    login,
    auth,
    business,
    webLogin,
    jobs,
    sessions,
    identities,
    removeMember: () => {
      member = false;
    },
  };
}

describe("entrar con Google (ADR 0020)", () => {
  it("reserves before starting, limits per minute and samples fixed signals", async () => {
    let clock = new Date(at);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const api = await fixture({ now: () => clock.toISOString() });
      vi.mocked(api.auth.reserveExchange).mockImplementation(
        async (_key, now) =>
          now.getTime() < new Date(at).getTime() + 60_000 ? 60 : 0,
      );
      for (const forwarded of ["synthetic-peer-a", "synthetic-peer-b"]) {
        const limited = await api.post(
          "/login/start",
          {},
          { "x-forwarded-for": forwarded, forwarded: `for=${forwarded}` },
        );
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toBe("60");
        expect(limited.headers.get("set-cookie")).toBeNull();
      }
      const limitedCallback = await api.callback(`state=${state}&code=abc`);
      expect(limitedCallback.status).toBe(303);
      expect(limitedCallback.headers.get("location")).toBe(
        "/app/#login=limite",
      );
      expect(api.webLogin.start).not.toHaveBeenCalled();
      expect(api.webLogin.complete).not.toHaveBeenCalled();
      const calls = vi.mocked(api.auth.reserveExchange).mock.calls;
      // El cliente se identifica por el socket, no por cabeceras reenviadas.
      expect(calls[0]?.[0]).toMatch(/^[a-f0-9]{64}$/);
      expect(calls[0]?.[0]).toBe(calls[1]?.[0]);
      expect(warn.mock.calls).toEqual([["web_login_limited"]]);
      clock = new Date(clock.getTime() + 60_000);
      expect((await api.post("/login/start", {})).status).toBe(200);
      expect(api.webLogin.start).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed when the gate is unavailable, without details", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const api = await fixture();
      vi.mocked(api.auth.reserveExchange).mockRejectedValue(
        new Error("private detail"),
      );
      for (let i = 0; i < 2; i++) {
        const result = await api.post("/login/start", {});
        expect(result.status).toBe(503);
        expect(await result.json()).toEqual({ error: "Service unavailable" });
      }
      expect((await api.callback(`state=${state}&code=abc`)).status).toBe(503);
      expect(api.webLogin.start).not.toHaveBeenCalled();
      expect(api.webLogin.complete).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([["web_login_unavailable"]]);
      expect(() =>
        businessSessions(
          {
            ...api.business,
            reserveExchange: undefined,
          } as unknown as BusinessApiAccess,
          "preview",
        ),
      ).toThrow("Business exchange gate required");
    } finally {
      warn.mockRestore();
    }
  });

  it("keys unknown peers and minute windows with a secret-separated HMAC", async () => {
    const api = await fixture();
    const gate = createExchangeGate(api.auth, "synthetic-secret", {
      perPeer: 2,
      perBusiness: 10,
    });
    await gate(undefined, new Date(at));
    await gate(undefined, new Date(new Date(at).getTime() + 1_000));
    await createExchangeGate(api.auth, "other-secret", {
      perPeer: 2,
      perBusiness: 10,
    })(undefined, new Date(at));
    const calls = vi.mocked(api.auth.reserveExchange).mock.calls;
    expect(calls[0]?.[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(calls[0]?.[0]).toBe(calls[1]?.[0]);
    expect(calls[0]?.[0]).not.toBe(calls[2]?.[0]);
    expect(calls[0]?.[2]).toEqual({ perPeer: 2, perBusiness: 10 });
  });

  it("start requires exact Origin and a strict, small body", async () => {
    const api = await fixture();
    for (const badOrigin of ["", "null", "https://evil.example", `${origin}/`])
      for (const path of ["/login/start", "/auth/logout"])
        expect(
          (
            await api.post(
              path,
              {},
              { origin: badOrigin, "x-forwarded-host": "empresa.example" },
            )
          ).status,
        ).toBe(403);
    for (const body of [
      null,
      [],
      { token: 1 },
      // Ya no hay enlaces de «Vincular Google»: un token es 400.
      { token: linkToken },
      { token: linkToken, return: "app" },
      { operatorId: "operator-1" },
    ])
      expect((await api.post("/login/start", body)).status).toBe(400);
    expect(
      (
        await api.post(
          "/login/start",
          {},
          {
            "content-type": "text/plain",
          },
        )
      ).status,
    ).toBe(415);
    expect(
      (await api.post("/login/start", { token: "A".repeat(300) })).status,
    ).toBe(413);
    expect(api.webLogin.start).not.toHaveBeenCalled();
    expect(api.auth.reserveExchange).not.toHaveBeenCalled();
  });

  it("start returns Google's URL and a Lax binding cookie", async () => {
    const api = await fixture();
    const login = await api.post("/login/start", {});
    expect(login.status).toBe(200);
    expect(await login.json()).toEqual({
      url: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
    });
    expect(login.headers.get("set-cookie")).toBe(
      `__Host-encorto-login=${loginBinding}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600; Secure`,
    );
    expect(api.webLogin.start).toHaveBeenLastCalledWith(new Date(at));
  });

  it("callback delivers the one-time code in the fragment and keeps the revocable cookie session", async () => {
    const api = await fixture();
    const response = await api.callback(`state=${state}&code=abc`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(okLocation);
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const cookies = response.headers.getSetCookie();
    const session = cookies.find((c) => c.startsWith("__Host-yacayo-business"));
    expect(session).toMatch(
      /^__Host-yacayo-business=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800; Secure$/,
    );
    expect(cookies).toContain(
      "__Host-encorto-login=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure",
    );
    expect(api.webLogin.complete).toHaveBeenCalledWith(
      state,
      loginBinding,
      "abc",
      new Date(at),
    );
    const raw = session?.split(";")[0]?.split("=")[1] ?? "";
    // Solo se guarda el hash de la sesión.
    expect(api.auth.openSignupSession).toHaveBeenCalledWith(
      "operator-1",
      hashToken(raw),
      new Date(at),
      new Date("2026-12-07T20:00:00.000Z"),
      "sub-1",
    );
    const cookie = session?.split(";")[0] ?? "";
    expect(
      (await api.request("/auth/me", { headers: { cookie } })).status,
    ).toBe(200);
    // «Salir» la revoca igual que antes.
    const logout = await api.post("/auth/logout", {}, { cookie });
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(
      (await api.request("/auth/me", { headers: { cookie } })).status,
    ).toBe(401);
  });

  it.each([
    ["unlinked", "no-vinculada"],
    ["unverified", "sin-verificar"],
    ["rejected", "vencido"],
    ["failed", "error"],
    ["limit", "limite"],
  ] as const)(
    "callback without a session (%s) explains it and sets no session",
    async (kind, outcome) => {
      const api = await fixture();
      api.webLogin.complete.mockResolvedValueOnce({ kind });
      const response = await api.callback(`state=${state}&code=abc`);
      expect(response.headers.get("location")).toBe(`/app/#login=${outcome}`);
      expect(
        response.headers
          .getSetCookie()
          .some((c) => c.includes("yacayo-business")),
      ).toBe(false);
      expect(api.auth.openSignupSession).not.toHaveBeenCalled();
    },
  );

  describe("volver al dashboard (/app/)", () => {
    const back = "__Secure-encorto-login-return";
    const withBack = (value = "app") =>
      `__Host-encorto-login=${loginBinding}; ${back}=${value}`;

    it("start with return=app is accepted and sets only the binding cookie", async () => {
      const api = await fixture();
      const started = await api.post("/login/start", { return: "app" });
      expect(started.status).toBe(200);
      expect(await started.json()).toEqual({
        url: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
      });
      expect(started.headers.getSetCookie()).toEqual([
        `__Host-encorto-login=${loginBinding}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600; Secure`,
      ]);
      expect(api.webLogin.start).toHaveBeenLastCalledWith(new Date(at));
    });

    it("start without return sets only the binding cookie", async () => {
      const api = await fixture();
      const started = await api.post("/login/start", {});
      expect(started.headers.getSetCookie()).toEqual([
        `__Host-encorto-login=${loginBinding}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600; Secure`,
      ]);
    });

    it("any other return value is 400", async () => {
      const api = await fixture();
      for (const body of [
        { return: "panel" },
        { return: "https://evil.example" },
        { return: "/app/" },
        { return: true },
        { return: null },
        { return: "app", extra: 1 },
      ])
        expect((await api.post("/login/start", body)).status).toBe(400);
      expect(api.webLogin.start).not.toHaveBeenCalled();
    });

    it("callback returns to /app/ (an old return cookie changes nothing)", async () => {
      const api = await fixture();
      const response = await api.callback(
        `state=${state}&code=abc`,
        withBack(),
      );
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(okLocation);
      const cookies = response.headers.getSetCookie();
      expect(cookies.some((c) => c.startsWith("__Host-yacayo-business="))).toBe(
        true,
      );
      expect(cookies).toContain(
        "__Host-encorto-login=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure",
      );
    });

    it("callback failures go to /app/#login=…", async () => {
      const api = await fixture();
      api.webLogin.complete.mockResolvedValueOnce({ kind: "unlinked" });
      const unlinked = await api.callback(
        `state=${state}&code=abc`,
        withBack(),
      );
      expect(unlinked.headers.get("location")).toBe("/app/#login=no-vinculada");
      const denied = await api.callback("error=access_denied", withBack());
      expect(denied.headers.get("location")).toBe("/app/#login=error");
      vi.mocked(api.auth.reserveExchange).mockResolvedValueOnce(60);
      const limited = await api.callback(`state=${state}&code=abc`, withBack());
      expect(limited.headers.get("location")).toBe("/app/#login=limite");
    });

    it("without the cookie (or with another value) the callback also goes to /app/", async () => {
      const api = await fixture();
      const ok = await api.callback(`state=${state}&code=abc`);
      expect(ok.headers.get("location")).toBe(okLocation);
      const evil = await api.callback(
        `state=${state}&code=abc`,
        withBack("https://evil.example"),
      );
      expect(evil.headers.get("location")).toBe(okLocation);
    });
  });

  describe("app móvil (D19): GET /login/start y encorto://login", () => {
    const challenge = Buffer.alloc(32, 4).toString("base64url");
    const appCookie = `${"__Host-encorto-login"}=app.${loginBinding}`;

    it("GET start with client=app and a S256 challenge redirects to Google with an app binding cookie", async () => {
      const api = await fixture();
      const started = await api.request(
        `/login/start?client=app&challenge=${challenge}`,
      );
      expect(started.status).toBe(303);
      expect(started.headers.get("location")).toBe(
        "https://accounts.google.com/o/oauth2/v2/auth?state=x",
      );
      expect(started.headers.getSetCookie()).toEqual([
        `__Host-encorto-login=app.${loginBinding}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600; Secure`,
      ]);
      expect(api.webLogin.start).toHaveBeenLastCalledWith(new Date(at), {
        client: "app",
        challenge,
      });
    });

    it("GET start only accepts exactly client=app and a valid challenge (no open redirect)", async () => {
      const api = await fixture();
      for (const query of [
        "",
        "client=app",
        `challenge=${challenge}`,
        `client=dashboard&challenge=${challenge}`,
        "client=app&challenge=corto",
        `client=app&challenge=${challenge}&return=https://evil.example`,
        `client=app&client=app&challenge=${challenge}`,
        `client=app&challenge=${challenge}&redirect_uri=encorto://x`,
      ])
        expect(
          (await api.request(`/login/start${query ? `?${query}` : ""}`)).status,
        ).toBe(400);
      expect(api.webLogin.start).not.toHaveBeenCalled();
      expect(api.auth.reserveExchange).not.toHaveBeenCalled();
    });

    it("GET start is rate limited like POST and goes back to the app", async () => {
      const api = await fixture();
      vi.mocked(api.auth.reserveExchange).mockResolvedValueOnce(60);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const limited = await api.request(
          `/login/start?client=app&challenge=${challenge}`,
        );
        expect(limited.status).toBe(303);
        expect(limited.headers.get("location")).toBe(
          "encorto://login?error=limite",
        );
        expect(limited.headers.getSetCookie()).toEqual([]);
        expect(api.webLogin.start).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it("callback of an app login goes to the deep link with the code and opens no cookie session", async () => {
      const api = await fixture();
      api.webLogin.complete.mockResolvedValueOnce({
        kind: "session",
        operatorId: "operator-1",
        identity: "sub-1",
        scope: "operator",
        client: "app",
        code: exchangeCode,
      });
      const response = await api.callback(`state=${state}&code=abc`, appCookie);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(
        `encorto://login?code=${exchangeCode}`,
      );
      // La cookie de vínculo llega sin el prefijo `app.`.
      expect(api.webLogin.complete).toHaveBeenCalledWith(
        state,
        loginBinding,
        "abc",
        new Date(at),
      );
      expect(
        response.headers
          .getSetCookie()
          .some((c) => c.includes("yacayo-business")),
      ).toBe(false);
      expect(api.auth.openSignupSession).not.toHaveBeenCalled();
    });

    it("app failures go to encorto://login?error=…, even before the request is found", async () => {
      const api = await fixture();
      api.webLogin.complete.mockResolvedValueOnce({
        kind: "unverified",
        client: "app",
      });
      expect(
        (await api.callback(`state=${state}&code=abc`, appCookie)).headers.get(
          "location",
        ),
      ).toBe("encorto://login?error=sin-verificar");
      api.webLogin.complete.mockResolvedValueOnce({ kind: "rejected" });
      expect(
        (await api.callback(`state=${state}&code=abc`, appCookie)).headers.get(
          "location",
        ),
      ).toBe("encorto://login?error=vencido");
      expect(
        (await api.callback("error=access_denied", appCookie)).headers.get(
          "location",
        ),
      ).toBe("encorto://login?error=error");
    });

    it("a signup session from the dashboard gets the code but no cookie session", async () => {
      const api = await fixture();
      api.webLogin.complete.mockResolvedValueOnce({
        kind: "session",
        operatorId: "prospecto-1",
        identity: "sub-9",
        scope: "signup",
        client: "dashboard",
        code: exchangeCode,
      });
      const response = await api.callback(`state=${state}&code=abc`);
      expect(response.headers.get("location")).toBe(okLocation);
      expect(api.auth.openSignupSession).not.toHaveBeenCalled();
    });
  });

  it("if the cookie session cannot open (e.g. E11000), the code still goes; if Google's step throws, error, not a 500", async () => {
    const api = await fixture();
    api.auth.openSignupSession.mockRejectedValueOnce(
      Object.assign(new Error("E11000 duplicate key"), { code: 11000 }),
    );
    const error = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await api.callback(`state=${state}&code=abc`);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(okLocation);
      const cookies = response.headers.getSetCookie();
      expect(cookies.some((c) => c.includes("yacayo-business"))).toBe(false);
      expect(cookies.join()).toContain("Max-Age=0");
      api.webLogin.complete.mockRejectedValueOnce(new Error("detalle"));
      const thrown = await api.callback(`state=${state}&code=abc`);
      expect(thrown.status).toBe(303);
      expect(thrown.headers.get("location")).toBe("/app/#login=error");
    } finally {
      error.mockRestore();
    }
    // El siguiente intento sí entra.
    expect(await api.login()).toMatch(/yacayo-business=/);
  });

  it("Desvincular Google or a new link closes the web sessions opened with the old identity", async () => {
    const api = await fixture();
    const cookie = await api.login();
    const me = () => api.request("/auth/me", { headers: { cookie } });
    expect((await me()).status).toBe(200);
    // Desvincular: la identidad ya no está activa.
    api.identities.delete("sub-1");
    expect((await me()).status).toBe(401);
    // Volver a vincularla reabre solo si es de la misma operadora.
    api.identities.set("sub-1", "operator-2");
    expect((await me()).status).toBe(401);
    api.identities.set("sub-1", "operator-1");
    expect((await me()).status).toBe(200);
    // Una vinculación nueva (otro sub) reemplaza la anterior.
    api.identities.delete("sub-1");
    api.identities.set("sub-2", "operator-1");
    expect((await me()).status).toBe(401);
    expect(api.webLogin.owner).toHaveBeenCalledWith("sub-1");
  });

  it("without Google login configured, a session opened with Google is not valid", async () => {
    const auth = (await fixture()).auth;
    const sessions = businessSessions(
      {
        businessId: "configured-business",
        origin,
        store: auth,
        reserveExchange: async () => 0,
        hasOperator: () => true,
        decodeOperator: () => null,
        chat: {} as BusinessApiAccess["chat"],
      },
      "preview",
    );
    const opened = await sessions.open("operator-1", new Date(at), "sub-1");
    const token = opened?.split(";")[0]?.split("=")[1] ?? "";
    const req = {
      headers: { cookie: `__Host-yacayo-business=${token}` },
    } as never;
    expect(await sessions.operator(req, new Date(at))).toBeNull();
    expect(await sessions.open("operator-1", new Date(at), "")).toBeNull();
  });

  it("callback requires exactly one binding cookie, state and code; Google errors are failures", async () => {
    const api = await fixture();
    const cases: [string, string | undefined, string][] = [
      [`state=${state}&code=abc`, "", "vencido"],
      [
        `state=${state}&code=abc`,
        `__Host-encorto-login=${loginBinding}; __Host-encorto-login=${loginBinding}`,
        "vencido",
      ],
      ["code=abc", undefined, "vencido"],
      [`state=${state}`, undefined, "vencido"],
      [`state=${state}&error=access_denied`, undefined, "error"],
    ];
    for (const [query, cookie, outcome] of cases) {
      const response = await api.callback(query, cookie);
      expect(response.headers.get("location")).toBe(`/app/#login=${outcome}`);
      expect(response.headers.getSetCookie().join()).toContain("Max-Age=0");
    }
    expect(api.webLogin.complete).not.toHaveBeenCalled();
  });

  it("rechecks the operator when opening the session and on every protected operation", async () => {
    const api = await fixture();
    const cookie = await api.login();
    api.removeMember();
    expect(
      (await api.request("/auth/me", { headers: { cookie } })).status,
    ).toBe(401);
    expect((await api.post("/auth/logout", {}, { cookie })).status).toBe(401);
    // completeGoogleLogin ya revisa la operadora; aquí la cookie tampoco se
    // abre y el canje de /v1 la vuelve a revisar (D19).
    const response = await api.callback(`state=${state}&code=abc`);
    expect(response.headers.get("location")).toBe(okLocation);
    expect(
      response.headers
        .getSetCookie()
        .some((c) => c.includes("yacayo-business")),
    ).toBe(false);
    expect(api.auth.openSignupSession).toHaveBeenCalledOnce();
  });

  it("the magic link is gone: no /acceso page and no exchange", async () => {
    const api = await fixture();
    for (const path of ["/acceso", "/acceso.js", "/acceso.css"])
      expect((await api.request(path)).status).toBe(404);
    expect(
      (await api.post("/auth/exchange", { token: linkToken })).status,
    ).toBe(404);
    expect(api.auth.exchangeLink).not.toHaveBeenCalled();
  });

  it("the /alta page is gone: signup only happens in the chat (ADR 0017)", async () => {
    // Aun con cuentas activadas, el portal no expone ninguna entrada de alta.
    const { business } = await fixture();
    const api = await fixture({
      business: {
        ...business,
        accounts: {} as NonNullable<BusinessApiAccess["accounts"]>,
      },
    });
    for (const path of ["/alta", "/alta.js", "/alta.css"])
      expect((await api.request(path)).status).toBe(404);
    expect((await api.post("/alta/cuenta", { token: linkToken })).status).toBe(
      404,
    );
  });

  it("/vincular is gone: there are no Vincular Google links anymore", async () => {
    const api = await fixture();
    for (const path of ["/vincular", "/vincular.js"])
      expect((await api.request(path)).status).toBe(404);
    expect((await api.request("/portal.css")).status).toBe(200);
  });
});

describe("business portal", () => {
  it.each(["preview", "live"] as const)(
    "hides operational routes in business %s even with session or bearer, and revokes logout",
    async (mode) => {
      const api = await fixture({
        mode,
        receiver: { scope: "scope", decode: () => ({ kind: "ignored" }) },
        replyStore: { record: vi.fn(), latest: vi.fn(async () => null) },
      });
      expect(
        (
          await api.request("/auth/me", {
            headers: { authorization: "Bearer old-bearer" },
          })
        ).status,
      ).toBe(401);
      const cookie = await api.login();
      for (const headers of [
        {},
        { authorization: "Bearer old-bearer" },
        { cookie },
      ]) {
        for (const path of [
          "/empresa/uso",
          "/templates",
          "/templates/recordatorio",
          "/template-tests",
          "/template-tests/job-1",
          "/test-chat/replies/latest",
        ]) {
          expect((await api.request(path, { headers })).status).toBe(404);
          expect(
            (
              await api.post(
                path,
                { template: "recordatorio", mode },
                { ...headers, origin: "https://evil.example" },
              )
            ).status,
          ).toBe(404);
        }
      }
      expect(api.jobs.size).toBe(0);
      const headers = { cookie };
      expect((await api.request("/auth/me", { headers })).status).toBe(200);
      expect((await api.request("/health")).status).toBe(200);
      const logout = await api.post("/auth/logout", {}, { cookie });
      expect(logout.status).toBe(200);
      expect((await api.request("/auth/me", { headers })).status).toBe(401);
    },
  );

  it("keeps portal routes absent without business and public catalog accessible", async () => {
    const api = await fixture({}, false);
    for (const path of ["/vincular", "/panel", "/auth/me", "/empresa/uso"])
      expect((await api.request(path)).status).toBe(404);
    expect((await api.post("/login/start", {})).status).toBe(404);
    for (const path of ["/health", "/templates"])
      expect((await api.request(path)).status).toBe(200);
  });

  it("Google login requires business configuration", () => {
    expect(() =>
      createApi({
        store: {} as TemplateStore,
        mode: "preview",
        webLogin: { start: vi.fn(), complete: vi.fn(), owner: vi.fn() },
      }),
    ).toThrow();
  });

  it("keeps patient classification for non-operators and rejects unverified deliveries without a patient receiver", async () => {
    const decode = vi.fn(() => ({ kind: "ignored" as const }));
    const api = await fixture({
      receiver: { scope: "scope", decode },
      replyStore: { record: vi.fn(), latest: vi.fn() },
    });
    vi.mocked(api.business.decodeOperator).mockReturnValue({
      operatorId: "not-authorized",
      messageKey: "message",
      sentAt: at,
      command: "uso",
    });
    api.removeMember();
    expect((await api.post("/webhooks/kapso", {})).status).toBe(200);
    expect(decode).toHaveBeenCalledOnce();
    expect(api.business.chat.enqueue).not.toHaveBeenCalled();
    const businessOnly = await fixture();
    businessOnly.business.validDelivery = vi.fn(() => false);
    expect((await businessOnly.post("/webhooks/kapso", {})).status).toBe(401);
    businessOnly.business.validDelivery = vi.fn(() => true);
    const ignored = await businessOnly.post("/webhooks/kapso", {});
    expect(await ignored.json()).toEqual({ status: "ignored" });
  });

  it("validates origin configuration and isolates HTTP preview cookies", async () => {
    const api = await fixture();
    for (const bad of [
      "http://example.com",
      "https://example.com/",
      "https://user:pass@example.com",
      "https://example.com/path",
      "ftp://localhost",
    ]) {
      expect(() =>
        businessSessions({ ...api.business, origin: bad }, "preview"),
      ).toThrow();
    }
    expect(() =>
      businessSessions(
        { ...api.business, origin: "http://localhost:3000" },
        "live",
      ),
    ).toThrow();
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      const fresh = await fixture();
      const preview = await fixture({
        business: { ...fresh.business, origin: `http://${host}:3000` },
      });
      const cookie = await preview.login({ origin: `http://${host}:3000` });
      expect(cookie).toMatch(/^yacayo-business-preview=/);
      const started = await preview.post(
        "/login/start",
        {},
        { origin: `http://${host}:3000` },
      );
      expect(started.headers.get("set-cookie")).toMatch(
        /^encorto-login-preview=.*SameSite=Lax; Path=\/; Max-Age=600$/,
      );
      const app = await preview.post(
        "/login/start",
        { return: "app" },
        { origin: `http://${host}:3000` },
      );
      expect(app.headers.getSetCookie()).toHaveLength(1);
    }
  });
});

describe("OAuth connections (ADR 0015)", () => {
  const binding = Buffer.alloc(32, 9).toString("base64url");
  const connections = () => ({
    start: vi.fn<NonNullable<ApiDependencies["connections"]>["start"]>(
      async () => ({
        url: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
        binding,
      }),
    ),
    complete: vi.fn<NonNullable<ApiDependencies["connections"]>["complete"]>(
      async () => "connected",
    ),
  });

  it("starts only with an operator session (Google login) from the same origin", async () => {
    const c = connections();
    const api = await fixture({ connections: c });
    const token = Buffer.alloc(32, 1).toString("base64url");
    const page = await api.request("/conectar");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('href="/portal.css"');
    expect((await api.post("/oauth/start", { token })).status).toBe(401);
    const cookie = await api.login();
    expect(
      (
        await api.post(
          "/oauth/start",
          { token },
          { cookie, origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);
    expect(c.start).not.toHaveBeenCalled();
    const ok = await api.post("/oauth/start", { token }, { cookie });
    expect(ok.status).toBe(200);
    expect(c.start).toHaveBeenCalledWith(token, "operator-1", new Date(at));
    expect(ok.headers.get("set-cookie")).toBe(
      `__Host-encorto-oauth=${binding}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600; Secure`,
    );
    c.start.mockResolvedValueOnce(null);
    expect((await api.post("/oauth/start", { token }, { cookie })).status).toBe(
      410,
    );
  });

  it("callback requires exactly one binding cookie and always clears it", async () => {
    const c = connections();
    const api = await fixture({ connections: c });
    const callback = (query: string, cookie?: string) =>
      api.request(`/oauth/callback?${query}`, {
        headers: cookie ? { cookie } : {},
      });
    const missing = await callback(`state=${state}&code=abc`);
    expect(missing.status).toBe(400);
    expect(missing.headers.get("set-cookie")).toContain("Max-Age=0");
    const twice = await callback(
      `state=${state}&code=abc`,
      `__Host-encorto-oauth=${binding}; __Host-encorto-oauth=${binding}`,
    );
    expect(twice.status).toBe(400);
    expect(c.complete).not.toHaveBeenCalled();
    const ok = await callback(
      `state=${state}&code=abc`,
      `__Host-encorto-oauth=${binding}`,
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("solo agenda citas que apruebes");
  });

  it("is unavailable without business configuration", () => {
    expect(() =>
      createApi({
        store: {} as TemplateStore,
        mode: "preview",
        connections: connections(),
      }),
    ).toThrow();
  });
});

describe("WhatsApp solo para pacientes", () => {
  it("«Entrar» no abre sesión: se encola solo quién y cuándo, sin texto", async () => {
    const api = await fixture();
    vi.mocked(api.business.decodeOperator).mockReturnValue({
      operatorId: "operator-1",
      messageKey: "m-entrar",
      sentAt: at,
      command: "entrar",
      waMessageId: "wamid.ABCDEFGHIJ",
    });
    const response = await api.post("/webhooks/kapso", {});
    expect(await response.json()).toEqual({ status: "queued" });
    expect(api.auth.openSignupSession).not.toHaveBeenCalled();
    expect(api.business.chat.enqueue).toHaveBeenCalledWith(
      {
        operatorId: "operator-1",
        messageKey: "m-entrar",
        sentAt: at,
        command: "ayuda",
      },
      new Date(at),
    );
    expect(api.sessions.size).toBe(0);
  });

  it("texto, comandos y medios de una operadora se encolan sin la operación", async () => {
    const api = await fixture();
    for (const message of [
      {
        operatorId: "operator-1",
        messageKey: "m-texto",
        sentAt: at,
        command: "operacion" as const,
        operation: { kind: "proposal" as const, text: "cobra a Ana 500" },
      },
      {
        operatorId: "operator-1",
        messageKey: "m-media",
        sentAt: at,
        command: "operacion" as const,
        operation: {
          kind: "media" as const,
          mediaId: "media-1",
          mediaType: "audio" as const,
          caption: "",
        },
      },
      {
        operatorId: "operator-1",
        messageKey: "m-salir",
        sentAt: at,
        command: "salir" as const,
      },
    ]) {
      vi.mocked(api.business.decodeOperator).mockReturnValue(message);
      expect((await api.post("/webhooks/kapso", {})).status).toBe(200);
      expect(api.business.chat.enqueue).toHaveBeenLastCalledWith(
        {
          operatorId: "operator-1",
          messageKey: message.messageKey,
          sentAt: at,
          command: "ayuda",
        },
        new Date(at),
      );
    }
    expect(api.auth.openSignupSession).not.toHaveBeenCalled();
  });

  it("el XML del CEP de una operadora conserva su operación; de un desconocido no", async () => {
    const api = await fixture();
    const operation = {
      kind: "media" as const,
      mediaId: "media-1",
      mediaType: "document" as const,
      caption: "CEP 0123456789abcdef",
    };
    vi.mocked(api.business.decodeOperator).mockReturnValue({
      operatorId: "operator-1",
      messageKey: "m-cep",
      sentAt: at,
      command: "operacion",
      operation,
    });
    expect((await api.post("/webhooks/kapso", {})).status).toBe(200);
    expect(api.business.chat.enqueue).toHaveBeenLastCalledWith(
      {
        operatorId: "operator-1",
        messageKey: "m-cep",
        sentAt: at,
        command: "operacion",
        operation,
      },
      new Date(at),
    );
    api.removeMember();
    api.business.accounts = {
      store: {
        touch: vi.fn(async () => "ok" as const),
      } as unknown as NonNullable<BusinessApiAccess["accounts"]>["store"],
      registry: {} as NonNullable<BusinessApiAccess["accounts"]>["registry"],
    };
    vi.mocked(api.business.decodeOperator).mockReturnValue({
      operatorId: "prospect-1",
      phone: "15555550100",
      messageKey: "m-cep-2",
      sentAt: at,
      command: "operacion",
      operation,
    });
    expect((await api.post("/webhooks/kapso", {})).status).toBe(200);
    expect(api.business.chat.enqueue).toHaveBeenLastCalledWith(
      {
        operatorId: "prospect-1",
        messageKey: "m-cep-2",
        sentAt: at,
        command: "ayuda",
      },
      new Date(at),
    );
  });

  it("un número desconocido no llega al agente prospecto; respeta el tope diario", async () => {
    const api = await fixture();
    api.removeMember();
    const touch = vi.fn(async () => "ok" as "ok" | "limit");
    api.business.accounts = {
      store: { touch } as unknown as NonNullable<
        BusinessApiAccess["accounts"]
      >["store"],
      registry: {} as NonNullable<BusinessApiAccess["accounts"]>["registry"],
    };
    vi.mocked(api.business.decodeOperator).mockReturnValue({
      operatorId: "prospect-1",
      phone: "15555550100",
      messageKey: "m-hola",
      sentAt: at,
      command: "entrar",
    });
    expect(await (await api.post("/webhooks/kapso", {})).json()).toEqual({
      status: "queued",
    });
    expect(api.business.chat.enqueue).toHaveBeenCalledWith(
      {
        operatorId: "prospect-1",
        messageKey: "m-hola",
        sentAt: at,
        command: "ayuda",
      },
      new Date(at),
    );
    touch.mockResolvedValue("limit");
    expect(await (await api.post("/webhooks/kapso", {})).json()).toEqual({
      status: "limited",
    });
    expect(api.business.chat.enqueue).toHaveBeenCalledTimes(1);
  });

  it("los pacientes con cita abierta siguen en su flujo", async () => {
    const enqueue = vi.fn(async () => "queued" as const);
    const api = await fixture({
      patients: {
        decode: vi.fn(() => ({
          phone: "5512345678",
          messageKey: "p-1",
          input: { kind: "button" as const, id: "pac_pagar" },
        })),
        owner: vi.fn(async () => "configured-business"),
        isOperator: vi.fn(() => false),
        enqueue,
      },
    });
    vi.mocked(api.business.decodeOperator).mockReturnValue(null);
    expect(await (await api.post("/webhooks/kapso", {})).json()).toEqual({
      status: "queued",
    });
    expect(enqueue).toHaveBeenCalledOnce();
    expect(api.business.chat.enqueue).not.toHaveBeenCalled();
  });
});
