import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import type {
  BusinessAuthStore,
  TemplateJob,
  TemplateStore,
} from "@yacayo/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessPage, accessScript } from "./business-access-page.js";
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
  const links = new Set([hashToken(linkToken)]);
  const sessions = new Map<string, { operatorId: string; expiresAt: Date }>();
  const queued = new Set<string>();
  const auth: BusinessAuthStore = {
    reserveExchange: vi.fn(async () => 0),
    queueLogin: vi.fn(async (_op, msg) => {
      if (queued.has(msg)) return "ignored" as const;
      queued.add(msg);
      return "queued" as const;
    }),
    claimLogin: vi.fn(async () => null),
    issueLink: vi.fn(async () => true),
    exchangeLink: vi.fn(async (link, session, now, expiresAt) => {
      if (!links.delete(link)) return null;
      sessions.set(session, { operatorId: "operator-1", expiresAt });
      return { operatorId: "operator-1" };
    }),
    session: vi.fn(async (hash, now) => {
      const session = sessions.get(hash);
      return session && session.expiresAt > now
        ? { operatorId: session.operatorId }
        : null;
    }),
    openSignupSession: vi.fn(async () => true),
    revoke: vi.fn(async (hash) => {
      sessions.delete(hash);
    }),
  };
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
  const deps: ApiDependencies = {
    store,
    ...(withBusiness ? { business } : {}),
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
  return {
    request,
    post,
    login,
    auth,
    business,
    jobs,
    sessions,
    queued,
    removeMember: () => {
      member = false;
    },
  };
}

describe("business portal", () => {
  it("reserves before lookup, preserves a limited link, and samples fixed signals", async () => {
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
          "/auth/exchange",
          { token: linkToken },
          {
            "x-forwarded-for": forwarded,
            "x-real-ip": forwarded,
            forwarded: `for=${forwarded}`,
          },
        );
        expect(limited.status).toBe(429);
        expect(limited.headers.get("retry-after")).toBe("60");
        expect(limited.headers.get("set-cookie")).toBeNull();
        expect(await limited.json()).toEqual({ error: "Request rejected" });
      }
      expect(api.auth.exchangeLink).not.toHaveBeenCalled();
      const calls = vi.mocked(api.auth.reserveExchange).mock.calls;
      expect(calls[0]?.[0]).toMatch(/^[a-f0-9]{64}$/);
      expect(calls[0]?.[0]).toBe(calls[1]?.[0]);
      expect(warn.mock.calls).toEqual([["business_exchange_limited"]]);
      clock = new Date(clock.getTime() + 60_000);
      expect(
        (await api.post("/auth/exchange", { token: linkToken })).status,
      ).toBe(200);
      expect(api.auth.exchangeLink).toHaveBeenCalledOnce();
      expect(vi.mocked(api.auth.reserveExchange).mock.calls[2]?.[0]).not.toBe(
        calls[0]?.[0],
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("fails closed for unavailable gates and exchange storage without leaking error details", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const api = await fixture();
      vi.mocked(api.auth.reserveExchange).mockRejectedValue(
        new Error("private detail"),
      );
      for (let i = 0; i < 2; i++) {
        const result = await api.post("/auth/exchange", { token: linkToken });
        expect(result.status).toBe(503);
        expect(result.headers.get("set-cookie")).toBeNull();
        expect(await result.json()).toEqual({ error: "Service unavailable" });
      }
      expect(api.auth.exchangeLink).not.toHaveBeenCalled();
      expect(warn.mock.calls).toEqual([["business_exchange_unavailable"]]);
      vi.mocked(api.auth.reserveExchange).mockResolvedValue(0);
      vi.mocked(api.auth.exchangeLink).mockRejectedValue(
        new Error("private detail"),
      );
      expect(
        (await api.post("/auth/exchange", { token: linkToken })).status,
      ).toBe(503);
      expect(warn).toHaveBeenCalledOnce();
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

  it("serves private first-party assets without consuming a link on GET or preview", async () => {
    const api = await fixture();
    for (const path of [
      "/acceso",
      "/acceso?token=raw-link",
      "/auth/exchange?token=raw-link",
      "/acceso.js",
    ]) {
      const response = await api.request(path);
      expect(response.status).toBe(path.startsWith("/auth/") ? 404 : 200);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const page = await api.request("/acceso");
    expect(page.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    const script = await (await api.request("/acceso.js")).text();
    expect(script.indexOf("history.replaceState")).toBeLessThan(
      script.indexOf("DOMContentLoaded"),
    );
    expect(script).not.toMatch(/console\.|https?:\/\//);
    expect(api.auth.exchangeLink).not.toHaveBeenCalled();
  });

  it("exchanges once, hashes both secrets, returns only identity and enforces expiry", async () => {
    const api = await fixture();
    const response = await api.post("/auth/exchange", { token: linkToken });
    expect(await response.json()).toEqual({
      businessId: "configured-business",
      role: "operator",
    });
    const header = response.headers.get("set-cookie") ?? "";
    expect(header).toMatch(
      /^__Host-yacayo-business=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800; Secure$/,
    );
    const cookie = header.split(";")[0] ?? "";
    const raw = cookie.split("=")[1] ?? "";
    expect(api.auth.exchangeLink).toHaveBeenCalledWith(
      hashToken(linkToken),
      hashToken(raw),
      new Date(at),
      new Date("2026-12-07T20:00:00.000Z"),
    );
    const repeated = await api.post("/auth/exchange", { token: linkToken });
    expect(repeated.status).toBe(401);
    const me = () => api.request("/auth/me", { headers: { cookie } });
    expect((await me()).status).toBe(200);
    for (const session of api.sessions.values())
      session.expiresAt = new Date(at);
    expect((await me()).status).toBe(401);
  });

  it("requires exact Origin and a strict exchange body, ignoring forwarded authority", async () => {
    const api = await fixture();
    for (const badOrigin of [
      "",
      "null",
      "https://evil.example",
      `${origin}/`,
    ]) {
      for (const path of ["/auth/exchange", "/auth/logout"]) {
        const response = await api.post(
          path,
          { token: linkToken },
          {
            origin: badOrigin,
            "x-forwarded-host": "empresa.example",
            "x-forwarded-proto": "https",
          },
        );
        expect(response.status).toBe(403);
      }
    }
    const missingOrigin = await api.request("/auth/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: linkToken }),
    });
    expect(missingOrigin.status).toBe(403);
    for (const body of [
      null,
      [],
      {},
      { token: 1 },
      { token: { value: "dato-de-prueba" } },
      { token: ["dato-de-prueba"] },
      { token: linkToken, businessId: "evil" },
      { token: linkToken.slice(1) },
      { token: `${linkToken}A` },
      { token: `${linkToken.slice(1)}!` },
      { token: "" },
    ]) {
      expect((await api.post("/auth/exchange", body)).status).toBe(400);
    }
    expect(
      (
        await api.post(
          "/auth/exchange",
          { token: linkToken },
          { "content-type": "text/plain" },
        )
      ).status,
    ).toBe(415);
    expect(
      (await api.post("/auth/exchange", { token: "A".repeat(2048) })).status,
    ).toBe(413);
    expect(api.auth.exchangeLink).not.toHaveBeenCalled();
    expect(api.auth.reserveExchange).not.toHaveBeenCalled();
  });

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
          "/template-tests/job-1/details",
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
      expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
      expect((await api.request("/auth/me", { headers })).status).toBe(401);
    },
  );

  it("rechecks membership on exchange and every protected operation", async () => {
    const api = await fixture();
    const cookie = await api.login();
    api.removeMember();
    for (const path of ["/auth/me"]) {
      expect((await api.request(path, { headers: { cookie } })).status).toBe(
        401,
      );
    }
    expect((await api.post("/auth/logout", {}, { cookie })).status).toBe(401);
    const enqueued = await api.post(
      "/template-tests",
      { template: "recordatorio", mode: "preview" },
      { cookie },
    );
    expect(enqueued.status).toBe(404);
    const other = await fixture();
    other.removeMember();
    const exchange = await other.post("/auth/exchange", { token: linkToken });
    expect(exchange.status).toBe(401);
    expect(other.auth.revoke).toHaveBeenCalled();
    expect(other.sessions.size).toBe(0);
  });

  it("queues decoded logins before patient classification, including redeliveries, without exposing secrets", async () => {
    const decode = vi.fn(() => ({
      kind: "invalid" as const,
      status: 401 as const,
    }));
    const api = await fixture({
      receiver: { scope: "scope", decode },
      replyStore: { record: vi.fn(), latest: vi.fn() },
    });
    const decodeOperator = vi.mocked(api.business.decodeOperator);
    decodeOperator.mockReturnValue({
      operatorId: "operator-1",
      messageKey: "message-1",
      sentAt: at,
      command: "entrar",
    });
    for (let i = 0; i < 2; i++) {
      const response = await api.post(
        "/webhooks/kapso",
        { signed: "Entrar" },
        { origin: "https://provider.example" },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "login_requested" });
    }
    expect(api.queued.size).toBe(1);
    expect(api.auth.queueLogin).toHaveBeenCalledWith(
      "operator-1",
      "message-1",
      new Date(at),
    );
    expect(decode).not.toHaveBeenCalled();
    decodeOperator.mockReturnValue(null);
    expect((await api.post("/webhooks/kapso", {})).status).toBe(401);
    expect(decode).toHaveBeenCalledOnce();
  });

  it("keeps portal routes absent without business and public catalog accessible", async () => {
    const api = await fixture({}, false);
    for (const path of ["/acceso", "/acceso.js", "/auth/me", "/empresa/uso"])
      expect((await api.request(path)).status).toBe(404);
    const exchange = await api.post("/auth/exchange", { token: linkToken });
    expect(exchange.status).toBe(404);
    for (const path of ["/health", "/templates"])
      expect((await api.request(path)).status).toBe(200);
  });

  it.each([
    "recordatorio",
    "confirmacion",
    "uso",
    "ultima-respuesta",
    "ayuda",
    "salir",
  ] as const)(
    "queues authorized %s without checking a web session or registering a patient",
    async (command) => {
      const decode = vi.fn(() => ({ kind: "ignored" as const }));
      const record = vi.fn();
      const api = await fixture({
        receiver: { scope: "scope", decode },
        replyStore: { record, latest: vi.fn() },
      });
      const message = {
        operatorId: "operator-1",
        messageKey: "message-1",
        sentAt: at,
        command,
      };
      vi.mocked(api.business.decodeOperator).mockReturnValue(message);
      vi.mocked(api.business.chat.enqueue)
        .mockResolvedValueOnce("queued")
        .mockResolvedValueOnce("duplicate");
      for (const status of ["queued", "duplicate"]) {
        const result = await api.post(
          "/webhooks/kapso",
          { command },
          { origin: "https://provider.example" },
        );
        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ status });
      }
      expect(api.business.chat.enqueue).toHaveBeenCalledWith(
        message,
        new Date(at),
      );
      expect(api.auth.session).not.toHaveBeenCalled();
      expect(api.auth.queueLogin).not.toHaveBeenCalled();
      expect(decode).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      vi.mocked(api.business.chat.enqueue).mockRejectedValue(
        new Error("private grant and phone"),
      );
      const failed = await api.post("/webhooks/kapso", {});
      expect(failed.status).toBe(503);
      expect(await failed.json()).toEqual({ error: "Service unavailable" });
    },
  );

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

  it("offers only an explicit sanitized business chat link inside the success section", () => {
    const page = accessPage("+525512345678");
    expect(page).toContain('<section id="business" hidden>');
    expect(page).toContain('href="https://wa.me/525512345678"');
    expect(page).not.toMatch(
      /<dl|fieldset|data-mode|id="requests"|id="accepted"|id="replies"/,
    );
    for (const phone of [
      undefined,
      "phone_number_id",
      '+5255" onclick="bad',
      "525512345678",
    ]) {
      const fallback = accessPage(phone);
      expect(fallback).not.toContain("wa.me/");
      expect(fallback).toContain(
        "Cierra esta página y vuelve a la conversación",
      );
    }
    expect(accessScript).not.toMatch(
      /\/empresa\/|\/templates|\/template-tests|\/test-chat|location\.(assign|replace|href)/,
    );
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
      const response = await preview.post(
        "/auth/exchange",
        { token: linkToken },
        { origin: `http://${host}:3000` },
      );
      const cookie = response.headers.get("set-cookie") ?? "";
      expect(response.status).toBe(200);
      expect(cookie).toMatch(/^yacayo-business-preview=/);
      expect(cookie).not.toContain("Secure");
    }
  });

  it.each([429, 503, 200])("manual exchange %i", async (exchangeStatus) => {
    const listeners = new Map<string, () => unknown>();
    const elements = new Map<string, object>();
    const document = {
      addEventListener: (event: string, callback: () => unknown) => {
        listeners.set(event, callback);
      },
      getElementById: (id: string) => {
        if (!elements.has(id)) {
          elements.set(id, {
            hidden: true,
            textContent: "",
            addEventListener: (event: string, callback: () => unknown) => {
              listeners.set(`${id}:${event}`, callback);
            },
          });
        }
        return elements.get(id);
      },
    };
    const location = { hash: `#${linkToken}`, pathname: "/acceso" };
    const history = {
      replaceState: vi.fn(() => {
        location.hash = "";
      }),
    };
    const fetch = vi.fn(async (_path: string, _options?: unknown) => ({
      ok: _path === "/auth/exchange" && exchangeStatus === 200,
      status: _path === "/auth/exchange" ? exchangeStatus : 401,
      headers: { get: () => "60" },
    }));
    runInNewContext(accessScript, { document, location, history, fetch });
    expect(location.hash).toBe("");
    expect(fetch).not.toHaveBeenCalled();
    listeners.get("DOMContentLoaded")?.();
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("/auth/me");
    await listeners.get("enter:click")?.();
    expect(fetch).toHaveBeenCalledWith("/auth/exchange", {
      credentials: "same-origin",
      cache: "no-store",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: linkToken }),
    });
    if (exchangeStatus === 200) {
      expect(elements.get("status")).toMatchObject({
        textContent: "Ya puedes volver al chat de WhatsApp",
      });
      expect(elements.get("business")).toMatchObject({ hidden: false });
      expect(elements.get("enter")).toMatchObject({
        hidden: true,
        disabled: false,
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      await listeners.get("logout:click")?.();
      expect(fetch.mock.calls[2]?.[0]).toBe("/auth/logout");
      return;
    }
    expect(elements.get("business")).toMatchObject({ hidden: true });
    expect(elements.get("status")).toMatchObject({
      textContent:
        exchangeStatus === 429
          ? "Demasiados intentos. Espera 60 segundos y pulsa Entrar para volver a intentarlo."
          : "El acceso no está disponible. Espera un momento y pulsa Entrar para volver a intentarlo.",
    });
    expect(elements.get("enter")).toMatchObject({
      hidden: false,
      disabled: false,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    await listeners.get("enter:click")?.();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2]).toEqual(fetch.mock.calls[1]);
  });
});

describe("OAuth connections (ADR 0015)", () => {
  const state = Buffer.alloc(32, 3).toString("base64url");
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

  it("starts only with an operator session from the same origin", async () => {
    const c = connections();
    const api = await fixture({ connections: c });
    const token = Buffer.alloc(32, 1).toString("base64url");
    const page = await api.request("/conectar");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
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
    expect(await ok.json()).toEqual({
      url: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
    });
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
    const denied = await callback(
      `state=${state}&error=access_denied`,
      `__Host-encorto-oauth=${binding}`,
    );
    expect(denied.status).toBe(400);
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
    expect(c.complete).toHaveBeenCalledWith(
      state,
      binding,
      "abc",
      new Date(at),
    );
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
