import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  createSealedBoxCipher,
  generateSealedBoxKeys,
} from "@encorto/adapter-cipher";
import {
  type Account,
  type AccountStore,
  type AppProfileStore,
  type BankRegistrar,
  type BankRegistrationStore,
  clabeSha256,
  connectionAad,
  memoryAppSessions,
  memoryConnectionStore,
  memoryEventOutbox,
  memoryOtp,
  type PlatformClabe,
  processNextBankRegistration,
  type TemplateStore,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BusinessApiAccess } from "../../business-access.js";
import {
  createApiConnections,
  createAppConnections,
  createPanelConnections,
} from "../../connections.js";
import { createApi } from "../../index.js";
import { createOperatorResolver, phoneCandidates } from "./compose/auth.js";
import type { V1Dependencies } from "./types.js";

// Alta → CLABE → calendario de una operadora nueva, todo por /v1 con bearer
// (sin chat de WhatsApp ni «Vincular Google»). Google y pey son simuladores:
// nada sale a la red. El único WhatsApp es la plantilla del código (aquí en
// preview: el código vuelve en `testCode`).

const START = new Date("2026-12-14T18:00:00.000Z");
const ORIGIN = "https://encorto.example";
const PHONE = "5512345678";
const OTHER = "5587654321";
const CLABE = "002010077777777771";
/** CLABEs sintéticas con dígito verificador válido (D22). */
const OTHER_CLABE = "012180000000000662";
const RESERVED_CLABE = "012180000000000772";
const GOOGLE_CODE = "4/simulated-google-code";
const business = {
  businessId: "platform",
  phoneNumberId: "123456",
  phones: ["5215599990000"],
  secret: "k".repeat(32),
};
const keys = generateSealedBoxKeys();
const oauthConfig = {
  clientId: "client-test",
  clientSecret: "secret-test",
  keys: { publicKey: keys.publicKey },
} as const;

const store: TemplateStore = {
  async insert() {},
  async get() {
    return null;
  },
  async claim() {
    return null;
  },
  async finish() {},
};

/** Cuentas en memoria con perfil, reintento y cola de registro de banco. */
function accountsDouble(now: () => Date) {
  const rows = new Map<string, Account & { claim?: string }>();
  const copy = (row: Account & { claim?: string }): Account => {
    const { claim: _claim, ...rest } = structuredClone(row);
    return rest;
  };
  const accounts: AccountStore = {
    async touch(operatorId, phone) {
      if (!rows.has(operatorId))
        rows.set(operatorId, {
          operatorId,
          phone,
          status: "prospecto",
          createdAt: now().toISOString(),
        });
      return "ok";
    },
    async get(id) {
      const row = rows.get(id);
      return row ? copy(row) : null;
    },
    async active() {
      return [];
    },
    async saveLead() {},
    async saveDraft(id, draft) {
      const row = rows.get(id);
      if (row?.status === "prospecto" && draft) row.draft = draft;
    },
    async completeSignup(id, profile, businessId, _now, bank) {
      const row = rows.get(id);
      if (row?.status !== "prospecto") return null;
      // Como el índice único de Mongo (D22).
      if (await accounts.clabeInUse(profile.clabe, id)) return "clabe_taken";
      const next: Account = {
        operatorId: id,
        phone: row.phone,
        status: "activa",
        businessId,
        profile,
        channel: "en-corto",
        bank: bank ?? { status: "por-registrar" },
        ...(row.platformClabeOwner ? { platformClabeOwner: true } : {}),
        createdAt: row.createdAt,
      };
      rows.set(id, next);
      return structuredClone(next);
    },
    async clabeInUse(clabe, id) {
      return [...rows.values()].some(
        (r) =>
          r.operatorId !== id &&
          r.status === "activa" &&
          r.profile?.clabe === clabe,
      );
    },
    async setPlatformClabeOwner(id, owner) {
      const row = rows.get(id);
      if (!row) return;
      if (owner) row.platformClabeOwner = true;
      else delete row.platformClabeOwner;
    },
    async setChannel() {},
    async setBank() {},
    async pendingBanks() {
      return [];
    },
  };
  const profiles: AppProfileStore = {
    get: accounts.get,
    clabeInUse: accounts.clabeInUse,
    async updateProfile(id, expected, profile, resetBank) {
      const row = rows.get(id);
      if (
        row?.status !== "activa" ||
        row.profile?.clabe !== expected.clabe ||
        row.profile.holder !== expected.holder
      )
        return null;
      if (
        profile.clabe !== row.profile.clabe &&
        (await accounts.clabeInUse(profile.clabe, id))
      )
        return "clabe_taken";
      row.profile = profile;
      if (typeof resetBank === "object") {
        row.bank = structuredClone(resetBank);
        delete row.claim;
      } else if (resetBank) {
        row.bank = { status: "por-registrar" };
        delete row.claim;
      }
      return copy(row);
    },
    async retryBank(id, expected, next) {
      const row = rows.get(id);
      if (
        row?.status !== "activa" ||
        row.profile?.clabe !== expected.clabe ||
        row.profile.holder !== expected.holder ||
        (row.bank?.status ?? null) !== expected.status
      )
        return null;
      row.bank = structuredClone(next);
      delete row.claim;
      return copy(row);
    },
  };
  // Misma cola que Mongo (reclamo atómico; `finishBank` exige reclamo y CLABE).
  let claims = 0;
  const banks: BankRegistrationStore = {
    async claimBank(at) {
      for (const row of rows.values()) {
        const bank = row.bank;
        if (row.status !== "activa" || !bank || row.claim) continue;
        const due = !bank.nextAt || bank.nextAt <= at.toISOString();
        if (!due) continue;
        if (bank.status !== "por-registrar" && bank.status !== "pendiente")
          continue;
        row.claim = `claim-${++claims}`;
        if (bank.status === "por-registrar") bank.status = "registrando";
        return {
          claim: row.claim,
          stale: false,
          account: { ...copy(row), bank: structuredClone(bank) },
        };
      }
      return null;
    },
    async finishBank(id, claim, bank, registered) {
      const row = rows.get(id);
      if (
        !row ||
        row.claim !== claim ||
        row.profile?.clabe !== registered.clabe ||
        row.profile.holder !== registered.holder
      )
        return false;
      row.bank = structuredClone(bank);
      delete row.claim;
      return true;
    },
  };
  return { rows, accounts, profiles, banks };
}

/** Simulador de Google: token (con PKCE), cuenta y revocación. */
function googleSimulator() {
  const challenges = new Set<string>();
  const calls: string[] = [];
  const transport = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url.split("?")[0] ?? url);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const verifier = form.get("code_verifier") ?? "";
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      if (
        form.get("grant_type") !== "authorization_code" ||
        form.get("code") !== GOOGLE_CODE ||
        form.get("client_secret") !== oauthConfig.clientSecret ||
        form.get("redirect_uri") !== `${ORIGIN}/oauth/callback` ||
        !challenges.has(challenge)
      )
        return json(400, { error: "invalid_grant" });
      return json(200, {
        access_token: "sim-access",
        refresh_token: "sim-refresh",
        scope:
          "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      });
    }
    if (url.startsWith("https://www.googleapis.com/calendar/v3/users/me/"))
      return json(200, { id: "ana@example.com" });
    if (url === "https://oauth2.googleapis.com/revoke") return json(200, {});
    return json(404, {});
  }) as typeof fetch;
  /** La operadora autoriza en Google: guarda el challenge y devuelve el state. */
  const authorize = (authUrl: string) => {
    const url = new URL(authUrl);
    expect(url.origin + url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(url.searchParams.get("redirect_uri")).toBe(
      `${ORIGIN}/oauth/callback`,
    );
    challenges.add(url.searchParams.get("code_challenge") ?? "");
    return url.searchParams.get("state") ?? "";
  };
  return { transport, authorize, calls };
}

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

async function fixture(options: { platformClabe?: PlatformClabe } = {}) {
  let now = START;
  const clock = () => now;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  const { rows, accounts, profiles, banks } = accountsDouble(clock);
  const appSessions = memoryAppSessions();
  const operators = createOperatorResolver(business, accounts);
  const outbox = memoryEventOutbox();
  const google = googleSimulator();
  // Solicitudes de la plataforma (donde las ve /oauth/callback) y un store
  // de conexiones por consultorio, como Mongo.
  const requests = memoryConnectionStore();
  const tenants = new Map<string, ReturnType<typeof memoryConnectionStore>>();
  const tenantStore = (businessId: string) => {
    if (businessId === business.businessId) return requests;
    let found = tenants.get(businessId);
    if (!found) {
      found = memoryConnectionStore();
      tenants.set(businessId, found);
    }
    return found;
  };
  const appConnect = createAppConnections({
    config: oauthConfig,
    requests,
    origin: ORIGIN,
    mode: "preview",
    platformBusinessId: business.businessId,
    openOwn: async (id) => tenantStore(id),
    transport: google.transport,
  });
  const v1: V1Dependencies = {
    appSessions,
    operators,
    auth: {
      otp: memoryOtp(),
      otpSecret: "o".repeat(32),
      preview: true,
      identity: {
        candidates: phoneCandidates(business),
        isOperator: async (id) => (await operators.resolve(id)) !== null,
        accounts,
      },
      log: vi.fn(),
    },
    signup: {
      accounts,
      ...(options.platformClabe
        ? { platformClabe: options.platformClabe }
        : {}),
    },
    me: {
      accounts: profiles,
      ...(options.platformClabe
        ? { platformClabe: options.platformClabe }
        : {}),
    },
    connections: {
      open: async (businessId) =>
        createPanelConnections(tenantStore(businessId)),
      app: appConnect,
    },
  };
  const access: BusinessApiAccess = {
    businessId: business.businessId,
    origin: ORIGIN,
    reserveExchange: vi.fn(async () => 0),
    hasOperator: () => false,
    decodeOperator: vi.fn(() => null),
    chat: {
      enqueue: vi.fn(async () => "queued" as const),
      claim: vi.fn(async () => null),
      finish: vi.fn(async () => {}),
    },
  };
  const server = createApi({
    store,
    mode: "preview",
    now: () => now.toISOString(),
    business: access,
    // /oauth/callback: regreso con `capture`.
    connections: createApiConnections(requests, ORIGIN),
    v1,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (
    path: string,
    init: { method?: string; body?: unknown; token?: string } = {},
  ) => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: {
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    let body: Record<string, unknown> | undefined;
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      body = undefined;
    }
    return { status: res.status, headers: res.headers, body };
  };
  /** Código por la plantilla de WhatsApp (en preview vuelve en testCode). */
  const login = async (phone: string) => {
    const sent = await call("/v1/auth/otp", {
      method: "POST",
      body: { phone },
    });
    expect(sent.status).toBe(202);
    const verified = await call("/v1/auth/otp/verify", {
      method: "POST",
      body: { phone, code: sent.body?.testCode },
    });
    expect(verified.status).toBe(200);
    return verified.body as { accessToken: string; scope: string };
  };
  const signup = async (phone: string, clabe = CLABE) => {
    const pair = await login(phone);
    expect(pair.scope).toBe("signup");
    const token = pair.accessToken;
    const draft = await call("/v1/signup/draft", {
      method: "PUT",
      token,
      body: {
        name: "Ana López",
        clinic: "Nutri Ana",
        priceMinor: 65_000,
        depositMinor: 20_000,
        clabe,
        holder: "Ana López",
      },
    });
    expect(draft.status).toBe(200);
    const confirmed = await call("/v1/signup/confirm", {
      method: "POST",
      token,
    });
    expect(confirmed.status).toBe(200);
    return token;
  };
  /** Alta hasta el borrador; devuelve el token y la respuesta del «Sí». */
  const trySignup = async (phone: string, clabe: string, again?: string) => {
    const token = again ?? (await login(phone)).accessToken;
    const draft = await call("/v1/signup/draft", {
      method: "PUT",
      token,
      body: {
        name: "Ana López",
        clinic: "Nutri Ana",
        priceMinor: 65_000,
        clabe,
        holder: "Ana López",
      },
    });
    expect(draft.status).toBe(200);
    const confirmed = await call("/v1/signup/confirm", {
      method: "POST",
      token,
    });
    return { token, confirmed };
  };
  /** Un turno del worker (registro en pey con el simulador). */
  const workerTurn = (registrar: BankRegistrar) =>
    processNextBankRegistration({
      store: banks,
      registrar,
      now: now,
      announce: async (account, bank) => {
        if (!account.businessId) return;
        await outbox.publish(
          {
            businessId: account.businessId,
            operatorId: account.operatorId,
            type: "bank.updated",
            data: { status: bank.status },
          },
          now,
        );
      },
    });
  /** El navegador sigue la URL de Google y vuelve por /oauth/callback. */
  const googleReturn = async (url: string, query?: string) => {
    const state = google.authorize(url);
    const back = await call(
      `/oauth/callback?${query ?? `state=${state}&code=${encodeURIComponent(GOOGLE_CODE)}&scope=x`}`,
    );
    return { state, back };
  };
  return {
    call,
    login,
    signup,
    trySignup,
    workerTurn,
    googleReturn,
    advance,
    rows,
    outbox,
    google,
    requests,
    tenantStore,
  };
}

/** Lee la vuelta fija: `encorto://conexion?…` o `https://…/app/#…`. */
function returned(location: string | null) {
  expect(location).toBeTruthy();
  const raw = location ?? "";
  const params = new URLSearchParams(
    raw.startsWith("encorto://")
      ? raw.split("?")[1]
      : (raw.split("#")[1] ?? ""),
  );
  return {
    base: raw.split(/[?#]/)[0],
    result: params.get("conexion"),
    provider: params.get("proveedor"),
    state: params.get("state") ?? "",
    ticket: params.get("ticket") ?? "",
  };
}

describe("alta → CLABE → calendario solo con /v1 y bearer", () => {
  it("una operadora nueva termina su onboarding sin WhatsApp ni «Vincular Google»", async () => {
    const f = await fixture();
    // 1. Alta.
    const token = await f.signup(PHONE);
    const me = await f.call("/v1/me", { token });
    expect(me.status).toBe(200);
    expect(me.body?.bank).toEqual({
      status: "por-registrar",
      message: expect.any(String),
      canRetry: false,
    });

    // 2. CLABE: el worker la registra (simulador de pey); pey la rechaza.
    const reject: BankRegistrar = {
      register: vi.fn(async () => ({
        status: "rejected" as const,
        reason: "INVALID_REQUEST",
      })),
      lookup: vi.fn(),
    };
    expect(await f.workerTurn(reject)).toBe(true);
    const operatorId = [...f.rows.keys()][0] as string;
    const businessId = f.rows.get(operatorId)?.businessId as string;
    expect(f.outbox.events.map((e) => [e.type, e.data])).toEqual([
      ["bank.updated", { status: "rechazada" }],
    ]);
    expect(f.outbox.events[0]).toMatchObject({ businessId, operatorId });
    const rejected = await f.call("/v1/me", { token });
    expect(rejected.body?.bank).toMatchObject({
      status: "rechazada",
      reason: "INVALID_REQUEST",
      canRetry: true,
      message: expect.stringContaining("vuelve a intentar"),
    });

    // Reintento desde la app: solo cambia el estado; el worker registra.
    const retry = await f.call("/v1/me/bank/retry", {
      method: "POST",
      token,
    });
    expect(retry.status).toBe(202);
    expect(retry.body?.bank).toMatchObject({
      status: "por-registrar",
      canRetry: false,
    });
    expect(reject.register).toHaveBeenCalledTimes(1);
    const accept: BankRegistrar = {
      register: vi.fn(async () => ({
        status: "registered" as const,
        peyId: "01JSIMULATEDPEYACCOUNT0001",
        codiStatus: "ACTIVE" as const,
      })),
      lookup: vi.fn(),
    };
    expect(await f.workerTurn(accept)).toBe(true);
    expect(accept.register).toHaveBeenCalledWith(
      expect.objectContaining({ clabe: CLABE, holder: "Ana López" }),
    );
    expect(f.outbox.events.at(-1)?.data).toEqual({ status: "activa" });
    const active = await f.call("/v1/me", { token });
    expect(active.body?.bank).toMatchObject({
      status: "activa",
      canRetry: false,
    });
    // Activa: reintentar no aplica.
    expect(
      (await f.call("/v1/me/bank/retry", { method: "POST", token })).status,
    ).toBe(409);

    // 3. Calendario desde la app (navegador del sistema → encorto://).
    const started = await f.call("/v1/connections/google-calendar/connect", {
      method: "POST",
      token,
      body: { return: "app" },
    });
    expect(started.status).toBe(200);
    expect(started.headers.get("set-cookie")).toBeNull();
    const { url, binding, expiresAt } = started.body as {
      url: string;
      binding: string;
      expiresAt: string;
    };
    expect(binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(new Date(START.getTime() + 600_000).toISOString());
    const { state, back } = await f.googleReturn(url);
    expect(back.status).toBe(303);
    const ret = returned(back.headers.get("location"));
    expect(ret).toMatchObject({
      base: "encorto://conexion",
      result: "autorizado",
      provider: "google-calendar",
      state,
    });
    // El código no se canjeó en el navegador.
    expect(f.google.calls).not.toContain("https://oauth2.googleapis.com/token");
    const done = await f.call("/v1/connections/google-calendar/complete", {
      method: "POST",
      token,
      body: { state: ret.state, ticket: ret.ticket, binding },
    });
    expect(done.status).toBe(200);
    expect(done.body?.connection).toMatchObject({
      provider: "google-calendar",
      state: "active",
      account: "ana@example.com",
    });
    expect(JSON.stringify(done.body)).not.toContain("sim-refresh");
    const list = await f.call("/v1/connections", { token });
    expect(list.body).toMatchObject({
      available: true,
      items: [{ provider: "google-calendar", state: "active" }],
    });
    // Queda en el consultorio de la cuenta, cifrada con su AAD (la que lee
    // el worker con la llave privada).
    const saved = await f.tenantStore(businessId).get("google-calendar");
    expect(saved?.connectedBy).toBe(operatorId);
    expect(
      await createSealedBoxCipher(keys).open(
        saved?.refreshToken as never,
        connectionAad(businessId, "preview", "google-calendar"),
      ),
    ).toBe("sim-refresh");
    expect(await f.requests.get("google-calendar")).toBeNull();
  });
});

describe("conectar con bearer: seguridad (DECISIONS.md, D8)", () => {
  async function started(
    f: Awaited<ReturnType<typeof fixture>>,
    token: string,
    ret: "web" | "app" | "app-link" = "web",
  ) {
    const res = await f.call("/v1/connections/google-calendar/connect", {
      method: "POST",
      token,
      body: { return: ret },
    });
    expect(res.status).toBe(200);
    return res.body as { url: string; binding: string };
  }

  it("la vuelta sale de la lista fija; una URL del cliente es 400", async () => {
    const f = await fixture();
    const token = await f.signup(PHONE);
    for (const body of [
      { return: "https://evil.example/robar" },
      { return: "encorto://otra" },
      { return: "web", returnUrl: "https://evil.example" },
      {},
    ])
      expect(
        (
          await f.call("/v1/connections/google-calendar/connect", {
            method: "POST",
            token,
            body,
          })
        ).status,
      ).toBe(400);
    expect(f.requests.requests).toHaveLength(0);
    const web = await started(f, token, "web");
    expect(
      returned((await f.googleReturn(web.url)).back.headers.get("location"))
        .base,
    ).toBe(`${ORIGIN}/app/`);
    const link = await started(f, token, "app-link");
    expect(
      returned((await f.googleReturn(link.url)).back.headers.get("location"))
        .base,
    ).toBe(`${ORIGIN}/app/conexion`);
  });

  it("un state ya usado no vuelve a servir (ni el regreso ni el canje)", async () => {
    const f = await fixture();
    const token = await f.signup(PHONE);
    const { url, binding } = await started(f, token);
    const { state, back } = await f.googleReturn(url);
    const ret = returned(back.headers.get("location"));
    // Segundo regreso con el mismo state: vencido, sin ticket nuevo.
    const again = await f.call(
      `/oauth/callback?state=${state}&code=${encodeURIComponent(GOOGLE_CODE)}`,
    );
    expect(returned(again.headers.get("location"))).toMatchObject({
      result: "vencido",
      ticket: "",
    });
    const body = { state: ret.state, ticket: ret.ticket, binding };
    const first = await f.call("/v1/connections/google-calendar/complete", {
      method: "POST",
      token,
      body,
    });
    expect(first.status).toBe(200);
    const reused = await f.call("/v1/connections/google-calendar/complete", {
      method: "POST",
      token,
      body,
    });
    expect(reused.status).toBe(422);
  });

  it("una solicitud vencida no se canjea", async () => {
    const f = await fixture();
    const token = await f.signup(PHONE);
    // Regresó a tiempo, pero la app tardó más de 5 minutos en completar.
    const slow = await started(f, token, "app");
    const { back } = await f.googleReturn(slow.url);
    const ret = returned(back.headers.get("location"));
    f.advance(5 * 60_000 + 1);
    const res = await f.call("/v1/connections/google-calendar/complete", {
      method: "POST",
      token,
      body: { state: ret.state, ticket: ret.ticket, binding: slow.binding },
    });
    expect(res.status).toBe(422);
    // Google regresa después de los 10 minutos de la solicitud.
    const late = await started(f, token, "app");
    f.advance(600_001);
    const expired = await f.googleReturn(late.url);
    expect(returned(expired.back.headers.get("location"))).toMatchObject({
      base: "encorto://conexion",
      result: "vencido",
      ticket: "",
    });
    expect(f.google.calls).not.toContain("https://oauth2.googleapis.com/token");
  });

  it("el state de otra operadora (o de otra sesión) no se canjea", async () => {
    const f = await fixture();
    const victim = await f.signup(PHONE);
    // Otra CLABE: una CLABE, una cuenta (D22).
    const attacker = await f.signup(OTHER, OTHER_CLABE);
    // La atacante empieza y manda su enlace; la víctima autoriza: el ticket
    // llega al navegador de la víctima.
    const mine = await started(f, attacker, "app");
    const { back } = await f.googleReturn(mine.url);
    const ret = returned(back.headers.get("location"));
    const proof = {
      state: ret.state,
      ticket: ret.ticket,
      binding: mine.binding,
    };
    // Aunque la víctima tuviera todo, su sesión no es la que empezó.
    expect(
      (
        await f.call("/v1/connections/google-calendar/complete", {
          method: "POST",
          token: victim,
          body: proof,
        })
      ).status,
    ).toBe(422);
    // Otra sesión de la misma operadora (otro teléfono) tampoco.
    f.advance(61_000); // un código nuevo exige esperar el minuto
    const second = (await f.login(OTHER)).accessToken;
    expect(
      (
        await f.call("/v1/connections/google-calendar/complete", {
          method: "POST",
          token: second,
          body: proof,
        })
      ).status,
    ).toBe(422);
    // Sin el ticket (solo con el state de la URL de Google) tampoco.
    expect(
      (
        await f.call("/v1/connections/google-calendar/complete", {
          method: "POST",
          token: attacker,
          body: { ...proof, ticket: mine.binding },
        })
      ).status,
    ).toBe(422);
    expect(f.google.calls).not.toContain("https://oauth2.googleapis.com/token");
  });

  it("cancelar en Google vuelve con «cancelado» y no deja nada que canjear", async () => {
    const f = await fixture();
    const token = await f.signup(PHONE);
    const { url } = await started(f, token, "web");
    const state = f.google.authorize(url);
    const back = await f.call(
      `/oauth/callback?state=${state}&error=access_denied`,
    );
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(
      `${ORIGIN}/app/#conexion=cancelado&proveedor=google-calendar`,
    );
    expect(f.requests.requests[0]?.status).toBe("done");
  });

  it("los cuerpos fuera del contrato son 400 y la cookie del panel no completa", async () => {
    const f = await fixture();
    const token = await f.signup(PHONE);
    for (const body of [
      { state: "x", ticket: "y" },
      { state: "x", ticket: "y", binding: "z", extra: 1 },
    ])
      expect(
        (
          await f.call("/v1/connections/google-calendar/complete", {
            method: "POST",
            token,
            body,
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await f.call("/v1/connections/dropbox/complete", {
          method: "POST",
          token,
          body: {},
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await f.call("/v1/connections/google-calendar/complete", {
          method: "POST",
          body: { state: "x", ticket: "y", binding: "z" },
        })
      ).status,
    ).toBe(401);
  });

  it("un regreso de Google con un state desconocido es 400, sin redirigir", async () => {
    const f = await fixture();
    const res = await f.call(
      `/oauth/callback?state=${"s".repeat(43)}&code=${encodeURIComponent(GOOGLE_CODE)}`,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("no reemplaza una conexión vigente", async () => {
    const f = await fixture();
    const token = await f.signup(PHONE);
    const a = await started(f, token, "app");
    const b = await started(f, token, "app");
    const ra = returned(
      (await f.googleReturn(a.url)).back.headers.get("location"),
    );
    const rb = returned(
      (await f.googleReturn(b.url)).back.headers.get("location"),
    );
    const complete = (r: typeof ra, binding: string) =>
      f.call("/v1/connections/google-calendar/complete", {
        method: "POST",
        token,
        body: { state: r.state, ticket: r.ticket, binding },
      });
    expect((await complete(ra, a.binding)).status).toBe(200);
    expect((await complete(rb, b.binding)).status).toBe(409);
    expect(
      (
        await f.call("/v1/connections/google-calendar/connect", {
          method: "POST",
          token,
          body: { return: "app" },
        })
      ).status,
    ).toBe(409);
  });
});

describe("una CLABE, una cuenta y la CLABE reservada (D22)", () => {
  const TAKEN = {
    error: {
      code: "clabe_taken",
      message:
        "Esa CLABE ya está registrada en otra cuenta. Si es tuya, escríbenos.",
    },
  };

  it("otra cuenta no activa una CLABE ya activa, ni la pone con PATCH /me", async () => {
    const f = await fixture();
    await f.signup(PHONE);
    const second = await f.trySignup(OTHER, CLABE);
    expect(second.confirmed).toMatchObject({ status: 409, body: TAKEN });
    // Sigue en alta y puede corregir la CLABE.
    expect(
      (await f.call("/v1/signup/draft", { token: second.token })).body,
    ).toMatchObject({ status: "prospecto" });
    const other = await f.trySignup(OTHER, OTHER_CLABE, second.token);
    expect(other.confirmed.status).toBe(200);
    const patched = await f.call("/v1/me", {
      method: "PATCH",
      token: other.token,
      body: { clabe: CLABE },
    });
    expect(patched).toMatchObject({ status: 409, body: TAKEN });
  });

  it("la reservada: su dueña queda activa sin pey; cualquier otra recibe la misma respuesta que una ocupada", async () => {
    const f = await fixture({
      platformClabe: { sha256: clabeSha256(RESERVED_CLABE) },
    });
    // Alguien que no es la dueña: no se revela que es la de la plataforma.
    const stranger = await f.trySignup(OTHER, RESERVED_CLABE);
    expect(stranger.confirmed).toMatchObject({ status: 409, body: TAKEN });
    // La dueña (el login con Google la marcó por su correo verificado).
    const pair = await f.login(PHONE);
    const ownerId = [...f.rows.values()].find(
      (r) => r.status === "prospecto" && r.phone.endsWith(PHONE),
    )?.operatorId as string;
    const row = f.rows.get(ownerId);
    if (row) row.platformClabeOwner = true;
    await f.call("/v1/signup/draft", {
      method: "PUT",
      token: pair.accessToken,
      body: {
        name: "Ana López",
        clinic: "Nutri Ana",
        priceMinor: 65_000,
        clabe: RESERVED_CLABE,
        holder: "Ana López",
      },
    });
    const confirmed = await f.call("/v1/signup/confirm", {
      method: "POST",
      token: pair.accessToken,
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body?.bank).toEqual({
      status: "activa",
      updatedAt: START.toISOString(),
      message: "Tu CLABE está activa: los cobros CoDi te llegan directo.",
      canRetry: false,
    });
    expect(f.rows.get(ownerId)?.bank).not.toHaveProperty("peyId");
    // El worker no la manda a pey (no hay nada en fila).
    const registrar: BankRegistrar = {
      register: vi.fn(),
      lookup: vi.fn(),
    };
    expect(await f.workerTurn(registrar)).toBe(false);
    expect(registrar.register).not.toHaveBeenCalled();
    expect(registrar.lookup).not.toHaveBeenCalled();
    // Ni el reintento.
    expect(
      (
        await f.call("/v1/me/bank/retry", {
          method: "POST",
          token: pair.accessToken,
        })
      ).status,
    ).toBe(409);
    // La CLABE reservada tampoco se puede poner con PATCH en otra cuenta.
    const other = await f.trySignup(OTHER, OTHER_CLABE, stranger.token);
    expect(other.confirmed.status).toBe(200);
    expect(
      await f.call("/v1/me", {
        method: "PATCH",
        token: other.token,
        body: { clabe: RESERVED_CLABE },
      }),
    ).toMatchObject({ status: 409, body: TAKEN });
  });
});
