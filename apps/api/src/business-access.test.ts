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
  createExchangeGate,
  sameOriginGuard,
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
  const auth = {
    reserveExchange: vi.fn(
      async (
        _peerKey: string,
        _now: Date,
        _limits: { perPeer: number; perBusiness: number },
      ) => 0,
    ),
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
    reserveExchange: createExchangeGate(auth, "synthetic-webhook-secret", {
      perPeer: 2,
      perBusiness: 10,
    }),
    hasOperator: () => member,
    decodeOperator: vi.fn(() => null),
    chat: {
      enqueue: vi.fn(async () => "queued" as const),
      claim: vi.fn(async () => null),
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
      async () => null,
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
  return {
    request,
    post,
    callback,
    auth,
    business,
    webLogin,
    jobs,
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
      for (const path of ["/login/start"])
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

  it("callback delivers the one-time code in the fragment and opens no cookie session (D19)", async () => {
    const api = await fixture();
    const response = await api.callback(`state=${state}&code=abc`);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(okLocation);
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.getSetCookie()).toEqual([
      "__Host-encorto-login=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure",
    ]);
    expect(api.webLogin.complete).toHaveBeenCalledWith(
      state,
      loginBinding,
      "abc",
      new Date(at),
    );
    // Ya no existen la sonda ni la salida de la cookie del panel.
    const cookie = `__Host-yacayo-business=${"a".repeat(43)}`;
    expect(
      (await api.request("/auth/me", { headers: { cookie } })).status,
    ).toBe(404);
    expect((await api.post("/auth/logout", {}, { cookie })).status).toBe(404);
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
        false,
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
    });
  });

  it("if Google's step throws, the callback goes back with error, not a 500", async () => {
    const api = await fixture();
    api.webLogin.complete.mockRejectedValueOnce(new Error("detalle"));
    const thrown = await api.callback(`state=${state}&code=abc`);
    expect(thrown.status).toBe(303);
    expect(thrown.headers.get("location")).toBe("/app/#login=error");
    // El siguiente intento sí entra.
    expect(
      (await api.callback(`state=${state}&code=abc`)).headers.get("location"),
    ).toBe(okLocation);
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

  it("the magic link is gone: no /acceso page and no exchange", async () => {
    const api = await fixture();
    for (const path of ["/acceso", "/acceso.js", "/acceso.css"])
      expect((await api.request(path)).status).toBe(404);
    expect(
      (await api.post("/auth/exchange", { token: linkToken })).status,
    ).toBe(404);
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
    "hides operational routes in business %s even with a bearer or an old cookie",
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
      ).toBe(404);
      const cookie = `__Host-yacayo-business=${"a".repeat(43)}`;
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
      expect((await api.request("/health")).status).toBe(200);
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
      expect(() => sameOriginGuard(bad, "preview")).toThrow();
      expect(() =>
        createApi({
          store: {} as TemplateStore,
          mode: "preview",
          business: { ...api.business, origin: bad },
        }),
      ).toThrow();
    }
    expect(() => sameOriginGuard("http://localhost:3000", "live")).toThrow();
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      const fresh = await fixture();
      const preview = await fixture({
        business: { ...fresh.business, origin: `http://${host}:3000` },
      });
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

describe("OAuth connections (ADR 0015, D8)", () => {
  const connections = () => ({
    capture: vi.fn<NonNullable<ApiDependencies["connections"]>["capture"]>(
      async () => null,
    ),
  });

  it("/conectar and POST /oauth/start are gone: connect only with bearer from /v1", async () => {
    const api = await fixture({ connections: connections() });
    const token = Buffer.alloc(32, 1).toString("base64url");
    for (const path of ["/conectar", "/conectar.js"])
      expect((await api.request(path)).status).toBe(404);
    expect((await api.post("/oauth/start", { token })).status).toBe(404);
  });

  it("callback redirects a captured request and otherwise answers 400 without effects", async () => {
    const c = connections();
    const api = await fixture({ connections: c });
    const missing = await api.request(
      `/oauth/callback?state=${state}&code=abc`,
    );
    expect(missing.status).toBe(400);
    expect(missing.headers.get("set-cookie")).toBeNull();
    expect(await missing.text()).toContain("No se conectó");
    expect(c.capture).toHaveBeenCalledWith(state, "abc", new Date(at));
    c.capture.mockResolvedValueOnce("/app/#conexion=autorizado");
    const ok = await api.request(`/oauth/callback?state=${state}&code=abc`);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/app/#conexion=autorizado");
    await api.request(`/oauth/callback?state=${state}&error=access_denied`);
    expect(c.capture).toHaveBeenLastCalledWith(state, null, new Date(at));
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
    expect(api.business.chat.enqueue).toHaveBeenCalledWith(
      {
        operatorId: "operator-1",
        messageKey: "m-entrar",
        sentAt: at,
        command: "ayuda",
      },
      new Date(at),
    );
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
  });

  it("el XML del CEP ya no conserva su operación: de nadie (D16)", async () => {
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
        command: "ayuda",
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

  // Ventana de 24 h de WhatsApp: un paciente que escribe «Hola» sin cita
  // abierta la abre (solo la hora, sin texto) y nadie le contesta por eso.
  function windowFixture(o: {
    owner?: string;
    known?: string;
    recordFails?: boolean;
  }) {
    const enqueue = vi.fn(async () => "queued" as const);
    const recordInbound = vi.fn(async () => {
      if (o.recordFails) throw new Error("not authorized");
      return "recorded" as const;
    });
    const known = vi.fn(async () => o.known);
    return {
      enqueue,
      recordInbound,
      known,
      api: fixture({
        patients: {
          decode: vi.fn(() => ({
            phone: "5512345678",
            messageKey: "p-hola",
            input: { kind: "text" as const, text: "Hola" },
          })),
          owner: vi.fn(async () => o.owner),
          enqueue,
          known,
          recordInbound,
        },
      }),
    };
  }

  it("«Hola» de un paciente sin cita abierta: abre la ventana sin texto y no entra a ningún flujo", async () => {
    const w = windowFixture({ known: "biz-1" });
    const api = await w.api;
    vi.mocked(api.business.decodeOperator).mockReturnValue(null);
    api.business.validDelivery = vi.fn(() => true);
    expect(await (await api.post("/webhooks/kapso", {})).json()).toEqual({
      status: "ignored",
    });
    expect(w.recordInbound).toHaveBeenCalledWith(
      { id: "p-hola", businessId: "biz-1", phone: "5512345678" },
      new Date(at),
    );
    expect(JSON.stringify(w.recordInbound.mock.calls)).not.toContain("Hola");
    expect(w.enqueue).not.toHaveBeenCalled();
    expect(api.business.chat.enqueue).not.toHaveBeenCalled();
  });

  it("D28: el wamid viaja a la cola (flujo) y al registro de la ventana", async () => {
    const wamid = "wamid.TEST0000000000";
    const enqueue = vi.fn(async () => "queued" as const);
    const recordInbound = vi.fn(async () => "recorded" as const);
    let owner: string | undefined = "biz-1";
    const api = await fixture({
      patients: {
        decode: vi.fn(() => ({
          phone: "5512345678",
          messageKey: "p-1",
          input: { kind: "text" as const, text: "Hola" },
          waMessageId: wamid,
        })),
        owner: vi.fn(async () => owner),
        enqueue,
        known: vi.fn(async () => "biz-1"),
        recordInbound,
      },
    });
    vi.mocked(api.business.decodeOperator).mockReturnValue(null);
    api.business.validDelivery = vi.fn(() => true);
    await api.post("/webhooks/kapso", {});
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ id: "p-1", waMessageId: wamid }),
      new Date(at),
    );
    owner = undefined;
    await api.post("/webhooks/kapso", {});
    expect(recordInbound).toHaveBeenCalledWith(
      {
        id: "p-1",
        businessId: "biz-1",
        phone: "5512345678",
        waMessageId: wamid,
      },
      new Date(at),
    );
  });

  it("failed/not_sent de algo que mandamos: 200, una línea de log y nada más", async () => {
    const log = vi.fn();
    const enqueue = vi.fn(async () => "queued" as const);
    const decode = vi.fn(() => null);
    const api = await fixture({
      patients: {
        decode,
        owner: vi.fn(async () => "biz-1"),
        enqueue,
        deliveryFailure: vi.fn(() => ({
          key: "delivery failed 131053",
          line: 'WhatsApp delivery failed: code=131053 title="Media upload error" to=***5678',
        })),
        log,
      },
    });
    const response = await api.post("/webhooks/kapso", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ignored" });
    expect(log).toHaveBeenCalledWith(
      "delivery failed 131053",
      'WhatsApp delivery failed: code=131053 title="Media upload error" to=***5678',
    );
    expect(decode).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(api.business.chat.enqueue).not.toHaveBeenCalled();
  });

  it("un número que no es paciente de nadie no deja registro", async () => {
    const w = windowFixture({});
    const api = await w.api;
    vi.mocked(api.business.decodeOperator).mockReturnValue(null);
    api.business.validDelivery = vi.fn(() => true);
    await api.post("/webhooks/kapso", {});
    expect(w.known).toHaveBeenCalledWith("5512345678");
    expect(w.recordInbound).not.toHaveBeenCalled();
    expect(w.enqueue).not.toHaveBeenCalled();
  });

  // D24: el número del cliente también está en BUSINESS_OPERATOR_PHONES (la
  // dueña se prueba con su propio número). Con cita abierta gana el cliente.
  const operatorMessage = {
    operatorId: "operator-1",
    phone: "525512345678",
    messageKey: "p-hola",
    sentAt: at,
    command: "operacion" as const,
  };

  it("operadora con cita abierta como cliente: su «Hola» va al flujo del cliente, sin aviso de la app", async () => {
    const w = windowFixture({ owner: "biz-1" });
    const api = await w.api;
    vi.mocked(api.business.decodeOperator).mockReturnValue(operatorMessage);
    expect(await (await api.post("/webhooks/kapso", {})).json()).toEqual({
      status: "queued",
    });
    expect(w.enqueue).toHaveBeenCalledWith(
      {
        id: "p-hola",
        businessId: "biz-1",
        phone: "5512345678",
        input: { kind: "text", text: "Hola" },
      },
      new Date(at),
    );
    // Nada de «Este WhatsApp ahora solo es para tus pacientes…».
    expect(api.business.chat.enqueue).not.toHaveBeenCalled();
    expect(w.recordInbound).not.toHaveBeenCalled();
  });

  it("operadora sin cita abierta como cliente: abre su ventana y recibe el aviso de la app como siempre", async () => {
    const w = windowFixture({ known: "biz-1" });
    const api = await w.api;
    vi.mocked(api.business.decodeOperator).mockReturnValue(operatorMessage);
    expect(await (await api.post("/webhooks/kapso", {})).json()).toEqual({
      status: "queued",
    });
    expect(w.enqueue).not.toHaveBeenCalled();
    expect(w.recordInbound).toHaveBeenCalledWith(
      { id: "p-hola", businessId: "biz-1", phone: "5512345678" },
      new Date(at),
    );
    expect(api.business.chat.enqueue).toHaveBeenCalledWith(
      {
        operatorId: "operator-1",
        messageKey: "p-hola",
        sentAt: at,
        command: "ayuda",
      },
      new Date(at),
    );
  });

  // D36: una imagen («ya pagué mira») ya no se pierde: con cita abierta va al
  // flujo del cliente (solo que llegó un archivo); sin cita, como siempre.
  function mediaFixture(owner: string | undefined) {
    const enqueue = vi.fn(async () => "queued" as const);
    return {
      enqueue,
      api: fixture({
        patients: {
          decode: vi.fn(() => ({
            phone: "5512345678",
            messageKey: "p-img",
            input: { kind: "media" as const },
          })),
          owner: vi.fn(async () => owner),
          enqueue,
          known: vi.fn(async () => "biz-1"),
          recordInbound: vi.fn(async () => "recorded" as const),
        },
      }),
    };
  }

  it("D36: imagen de un cliente con cita abierta va a su flujo, aunque sea operadora", async () => {
    const m = mediaFixture("biz-1");
    const api = await m.api;
    vi.mocked(api.business.decodeOperator).mockReturnValue(operatorMessage);
    expect(await (await api.post("/webhooks/kapso", {})).json()).toEqual({
      status: "queued",
    });
    expect(m.enqueue).toHaveBeenCalledWith(
      {
        id: "p-img",
        businessId: "biz-1",
        phone: "5512345678",
        input: { kind: "media" },
      },
      new Date(at),
    );
    expect(api.business.chat.enqueue).not.toHaveBeenCalled();
  });

  it("D36: imagen de una operadora sin cita abierta: el aviso de la app como siempre", async () => {
    const m = mediaFixture(undefined);
    const api = await m.api;
    vi.mocked(api.business.decodeOperator).mockReturnValue(operatorMessage);
    await api.post("/webhooks/kapso", {});
    expect(m.enqueue).not.toHaveBeenCalled();
    expect(api.business.chat.enqueue).toHaveBeenCalledWith(
      {
        operatorId: "operator-1",
        messageKey: "p-hola",
        sentAt: at,
        command: "ayuda",
      },
      new Date(at),
    );
  });

  it("BAJA va primero aunque el número sea de una operadora con cita abierta", async () => {
    const enqueue = vi.fn(async () => "queued" as const);
    const optOut = vi.fn(async () => true);
    const withOptOut = await fixture({
      payments: { optOut } as unknown as NonNullable<
        ApiDependencies["payments"]
      >,
      patients: {
        decode: vi.fn(() => ({
          phone: "5512345678",
          messageKey: "p-baja",
          input: { kind: "text" as const, text: "BAJA" },
        })),
        owner: vi.fn(async () => "biz-1"),
        enqueue,
      },
    });
    vi.mocked(withOptOut.business.decodeOperator).mockReturnValue(
      operatorMessage,
    );
    expect(await (await withOptOut.post("/webhooks/kapso", {})).json()).toEqual(
      { status: "opted_out" },
    );
    expect(optOut).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
    expect(withOptOut.business.chat.enqueue).not.toHaveBeenCalled();
  });

  it("si no se puede guardar la hora, el webhook responde igual", async () => {
    const w = windowFixture({ known: "biz-1", recordFails: true });
    const api = await w.api;
    vi.mocked(api.business.decodeOperator).mockReturnValue(null);
    api.business.validDelivery = vi.fn(() => true);
    const response = await api.post("/webhooks/kapso", {});
    expect(response.status).toBe(200);
    expect(w.recordInbound).toHaveBeenCalledOnce();
  });
});
