import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  type Account,
  type AccountStore,
  type AppProfileStore,
  clabeSha256,
  clientChallengeOf,
  exchangeCodeDigest,
  googleAccountId,
  googleOperatorId,
  hashTestPassword,
  memoryAppSessions,
  memoryDevices,
  memoryOtp,
  passwordAccountId,
  type TemplateStore,
  testLoginLinkDigest,
  type WebLoginStore,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../../index.js";
import {
  composeTestLogin,
  composeV1Auth,
  createOperatorResolver,
  phoneCandidates,
} from "./compose/auth.js";
import type { V1Dependencies } from "./types.js";

// Entrar, alta, dispositivos y preferencias de punta a punta por HTTP, con
// los fakes en memoria de los puertos.

const NOW = new Date("2026-12-14T18:00:00.000Z");
const PHONE = "5512345678";
const CLABE = "002010077777777771";
const business = {
  businessId: "platform",
  phoneNumberId: "123456",
  phones: ["5215599990000"],
  operatorEmails: ["ana@example.com"],
  secret: "k".repeat(32),
};
// Configurada como 521…: el id canónico es el mismo que entra con 10 dígitos.
const [fixedId] = phoneCandidates(business)("5599990000");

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

function accountsDouble() {
  const rows = new Map<string, Account>();
  /** Digest de enlace de usuario de prueba → operatorId (D23). */
  const links = new Map<string, string>();
  const accounts: AccountStore = {
    async touch(operatorId, phone) {
      if (!rows.has(operatorId))
        rows.set(operatorId, {
          operatorId,
          phone,
          status: "prospecto",
          createdAt: NOW.toISOString(),
        });
      return "ok";
    },
    async get(id) {
      const row = rows.get(id);
      return row ? structuredClone(row) : null;
    },
    async active() {
      return [];
    },
    async saveLead() {},
    async saveDraft(id, draft) {
      const row = rows.get(id);
      if (row?.status === "prospecto" && draft) row.draft = draft;
    },
    async completeSignup(id, profile, businessId) {
      const row = rows.get(id);
      if (row?.status !== "prospecto") return null;
      const next: Account = {
        operatorId: id,
        phone: row.phone,
        status: "activa",
        businessId,
        profile,
        channel: "en-corto",
        bank: { status: "por-registrar" },
        createdAt: row.createdAt,
      };
      rows.set(id, next);
      return structuredClone(next);
    },
    async clabeInUse() {
      return false;
    },
    async setPlatformClabeOwner(id, owner) {
      const row = rows.get(id);
      if (row && owner) row.platformClabeOwner = true;
      else if (row) delete row.platformClabeOwner;
    },
    async setTestLoginLinks(id, next) {
      for (const [link, owner] of links) if (owner === id) links.delete(link);
      for (const link of next) links.set(link, id);
    },
    async findTestLoginLink(link) {
      const row = rows.get(links.get(link) ?? "");
      return row?.status === "activa" ? structuredClone(row) : null;
    },
    async setChannel() {},
    async setBank() {},
    async pendingBanks() {
      return [];
    },
  };
  return { accounts, rows, links };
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

/** Códigos de canje en memoria, con las reglas del store de Mongo (D19). */
function googleCodes(now: () => Date) {
  type Row = Parameters<WebLoginStore["issueExchange"]>[0] & { used?: true };
  const rows = new Map<string, Row>();
  const store: Pick<WebLoginStore, "takeExchange"> = {
    async takeExchange(codeHash, challenge, at) {
      const row = rows.get(codeHash);
      if (
        !row ||
        row.used ||
        row.expiresAt <= at ||
        row.clientChallenge !== challenge
      )
        return null;
      row.used = true;
      return {
        operatorId: row.operatorId,
        identity: row.identity,
        scope: row.scope,
      };
    },
  };
  /** Lo que deja el callback: devuelve el código en claro. */
  const issue = (
    operatorId: string,
    scope: "operator" | "signup",
    clientChallenge?: string,
  ) => {
    const code = randomBytes(32).toString("base64url");
    rows.set(exchangeCodeDigest(code), {
      codeHash: exchangeCodeDigest(code),
      operatorId,
      identity: "sub-1",
      scope,
      ...(clientChallenge ? { clientChallenge } : {}),
      expiresAt: new Date(now().getTime() + 60_000),
    });
    return code;
  };
  return { store, issue };
}

// Usuarios de prueba (D23): el hash se calcula una vez (scrypt real, N mínimo).
const TEST_PASSWORD = "clave-de-jurado-1";
const testUsersHash = hashTestPassword(TEST_PASSWORD, {
  N: 2 ** 14,
  r: 8,
  p: 1,
});

async function fixture(
  over: {
    preview?: boolean;
    hops?: number;
    /** Correos de TEST_LOGIN_USERS (todos con TEST_PASSWORD). */
    testUsers?: string[];
    /** PLATFORM_CLABE_SHA256 (CLABE reservada, D22). */
    platformClabe?: { sha256: string };
    /** `linkTo` por correo de usuario de prueba (D23). */
    linkTo?: Record<string, string>;
  } = {},
) {
  const { accounts, rows, links } = accountsDouble();
  const appSessions = memoryAppSessions();
  const otp = memoryOtp();
  const devices = memoryDevices();
  const operators = createOperatorResolver(business, accounts);
  const log = vi.fn();
  const limiter = vi.fn(async (_bucket: string, _key: string, _now: Date) => 0);
  const google = googleCodes(() => NOW);
  const password = over.testUsers
    ? composeTestLogin({
        business,
        accounts,
        log,
        config: {
          otpSecret: "o".repeat(32),
          testLoginUsers: await Promise.all(
            over.testUsers.map(async (email) => ({
              email,
              hash: await testUsersHash,
              ...(over.linkTo?.[email] ? { linkTo: over.linkTo[email] } : {}),
            })),
          ),
        },
      })
    : undefined;
  const v1: V1Dependencies = {
    appSessions,
    operators,
    limiter,
    ...(over.hops !== undefined ? { trustProxyHops: over.hops } : {}),
    auth: {
      otp,
      otpSecret: "o".repeat(32),
      preview: over.preview ?? true,
      google: google.store,
      ...(password ? { password } : {}),
      identity: {
        candidates: phoneCandidates(business),
        isOperator: async (id) => (await operators.resolve(id)) !== null,
        accounts,
      },
      devices,
      log,
    },
    signup: {
      accounts,
      ...(over.platformClabe ? { platformClabe: over.platformClabe } : {}),
    },
    // GET /v1/me solo lee la cuenta.
    me: { accounts: accounts as unknown as AppProfileStore },
    devices: { store: devices },
    notifications: { store: devices },
  };
  const server = createApi({
    store,
    mode: "preview",
    now: () => NOW.toISOString(),
    v1,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (
    path: string,
    init: {
      method?: string;
      body?: unknown;
      token?: string;
      headers?: Record<string, string>;
    } = {},
  ) => {
    const res = await fetch(`${base}/v1${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.headers ?? {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
    };
  };
  const login = async (phone = PHONE) => {
    const sent = await call("/auth/otp", {
      method: "POST",
      body: { phone: `+52${phone}` },
    });
    expect(sent.status).toBe(202);
    const verified = await call("/auth/otp/verify", {
      method: "POST",
      body: { phone, code: sent.body?.testCode, deviceLabel: "iPhone" },
    });
    expect(verified.status).toBe(200);
    return verified.body as {
      accessToken: string;
      refreshToken: string;
      scope: string;
    };
  };
  return {
    call,
    login,
    rows,
    links,
    otp,
    devices,
    log,
    limiter,
    appSessions,
    google,
  };
}

describe("v1 auth", () => {
  it("detrás del ALB (TRUST_PROXY_HOPS=1) el tope por IP usa la IP del cliente", async () => {
    const f = await fixture({ hops: 1 });
    const sent = await f.call("/auth/otp", {
      method: "POST",
      body: { phone: "5599990000" },
      headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.7" },
    });
    expect(sent.status).toBe(202);
    expect(f.limiter).toHaveBeenCalledWith(
      "otp.ip",
      "203.0.113.7",
      expect.any(Date),
    );
  });

  it("un TRUST_PROXY_HOPS que no corresponde no bloquea en silencio: deja línea en el log", async () => {
    const f = await fixture({ hops: 2 });
    // Solo el ALB delante (1 entrada): con 2 saltos cae a la IP del socket.
    // El primer tope que se consulta es otp.ip.
    f.limiter.mockResolvedValueOnce(3600);
    const limited = await f.call("/auth/otp", {
      method: "POST",
      body: { phone: "5599990000" },
      headers: { "x-forwarded-for": "203.0.113.7" },
    });
    expect(limited.status).toBe(429);
    const lines = f.log.mock.calls.map((c) => String(c[0]));
    expect(lines).toContainEqual(
      expect.stringMatching(/^TRUST_PROXY_HOPS=2, pero la petición trae 1 /),
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^Tope por IP de códigos alcanzado \(otp\.ip, 20\/h\) con TRUST_PROXY_HOPS=2/,
      ),
    );
    expect(lines.join("\n")).not.toContain("203.0.113.7");
  });

  it("una operadora fija entra con el código de preview", async () => {
    const f = await fixture();
    const pair = await f.login("5599990000");
    expect(pair.scope).toBe("operator");
    expect(f.log).toHaveBeenCalledWith(
      expect.stringMatching(/^OTP preview •••• 0000: \d{6}$/),
    );
    expect(f.limiter).toHaveBeenCalledWith(
      "otp.phone",
      "5599990000",
      expect.any(Date),
    );
    const sessions = await f.call("/auth/sessions", {
      token: pair.accessToken,
    });
    expect(sessions.body).toEqual({
      items: [
        {
          id: expect.any(String),
          scope: "operator",
          label: "iPhone",
          createdAt: NOW.toISOString(),
          lastUsedAt: NOW.toISOString(),
          current: true,
        },
      ],
    });
    expect(fixedId).toBeDefined();
  });

  it("valida la forma: 400 por teléfono, código o llaves de más", async () => {
    const f = await fixture();
    for (const body of [
      { phone: "123" },
      { phone: PHONE, extra: 1 },
      { telefono: PHONE },
    ])
      expect((await f.call("/auth/otp", { method: "POST", body })).status).toBe(
        400,
      );
    expect(
      (
        await f.call("/auth/otp/verify", {
          method: "POST",
          body: { phone: PHONE, code: "12345" },
        })
      ).status,
    ).toBe(400);
  });

  it("código incorrecto es 401 y el tope es 429 con Retry-After", async () => {
    const f = await fixture();
    const wrong = await f.call("/auth/otp/verify", {
      method: "POST",
      body: { phone: PHONE, code: "000000" },
    });
    expect(wrong.status).toBe(401);
    expect((wrong.body?.error as { code: string } | undefined)?.code).toBe(
      "unauthorized",
    );
    f.limiter.mockResolvedValueOnce(42);
    const limited = await f.call("/auth/otp", {
      method: "POST",
      body: { phone: PHONE },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("42");
  });

  it("en live el código por WhatsApp no es una forma de entrar: 410 otp_disabled en pedir y verificar (D19)", async () => {
    const live = await fixture({ preview: false });
    for (const [path, body] of [
      ["/auth/otp", { phone: PHONE }],
      ["/auth/otp/verify", { phone: PHONE, code: "123456" }],
    ] as const) {
      const res = await live.call(path, { method: "POST", body });
      expect(res.status).toBe(410);
      expect((res.body?.error as { code: string } | undefined)?.code).toBe(
        "otp_disabled",
      );
    }
    expect(live.otp.rows.size).toBe(0);
    expect(live.limiter).not.toHaveBeenCalled();
    expect(live.log).not.toHaveBeenCalled();
  });

  it("refresh rota una vez; reusar el viejo tumba la sesión", async () => {
    const f = await fixture();
    const pair = await f.login("5599990000");
    const next = await f.call("/auth/refresh", {
      method: "POST",
      body: { refreshToken: pair.refreshToken },
    });
    expect(next.status).toBe(200);
    expect(next.body?.scope).toBe("operator");
    const reused = await f.call("/auth/refresh", {
      method: "POST",
      body: { refreshToken: pair.refreshToken },
    });
    expect(reused.status).toBe(401);
    expect(
      (
        await f.call("/auth/sessions", {
          token: next.body?.accessToken as string,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await f.call("/auth/refresh", {
          method: "POST",
          body: { refreshToken: "short" },
        })
      ).status,
    ).toBe(401);
  });

  it("logout cierra la sesión y borra su push; revocar otra sesión", async () => {
    const f = await fixture();
    const a = await f.login("5599990000");
    const b = await f.call("/auth/otp", {
      method: "POST",
      body: { phone: "5599990000" },
    });
    // Reenvío antes del minuto: el store lo frena.
    expect(b.status).toBe(429);
    const reg = await f.call("/devices", {
      method: "POST",
      token: a.accessToken,
      body: { expoToken: "ExponentPushToken[abcdefghijk]", platform: "ios" },
    });
    expect(reg.status).toBe(201);
    expect(f.devices.devices).toHaveLength(1);
    const list = await f.call("/auth/sessions", { token: a.accessToken });
    const [mine] = (list.body?.items ?? []) as { id: string }[];
    expect(
      (
        await f.call("/auth/sessions/nope", {
          method: "DELETE",
          token: a.accessToken,
        })
      ).status,
    ).toBe(404);
    expect(
      (await f.call("/auth/logout", { method: "POST", token: a.accessToken }))
        .status,
    ).toBe(204);
    expect(f.devices.devices).toHaveLength(0);
    expect(
      (await f.call("/auth/sessions", { token: a.accessToken })).status,
    ).toBe(401);
    expect(mine?.id).toBeDefined();
  });
});

describe("v1 entrar con Google (D19)", () => {
  const emailOperator = googleOperatorId("platform", "ana@example.com");

  it("una operadora fija canjea su código (también en live) y /me responde; el código es de un solo uso", async () => {
    const f = await fixture({ preview: false });
    const code = f.google.issue(fixedId?.operatorId ?? "", "operator");
    const res = await f.call("/auth/google/exchange", {
      method: "POST",
      body: { code, deviceLabel: "Chrome" },
    });
    expect(res.status).toBe(200);
    expect(res.body?.scope).toBe("operator");
    expect(f.limiter).toHaveBeenCalledWith(
      "google.exchange",
      expect.any(String),
      expect.any(Date),
    );
    const token = res.body?.accessToken as string;
    expect((await f.call("/me", { token })).body).toMatchObject({
      operatorId: fixedId?.operatorId,
      businessId: "platform",
      phone: "5599990000",
    });
    const again = await f.call("/auth/google/exchange", {
      method: "POST",
      body: { code },
    });
    expect(again.status).toBe(401);
    expect((again.body?.error as { code: string } | undefined)?.code).toBe(
      "unauthorized",
    );
    // Refresh rota igual que con el código de WhatsApp.
    const next = await f.call("/auth/refresh", {
      method: "POST",
      body: { refreshToken: res.body?.refreshToken },
    });
    expect(next.status).toBe(200);
  });

  it("una fija por correo (BUSINESS_OPERATOR_EMAILS) opera sin teléfono: /me con phone null", async () => {
    const f = await fixture({ preview: false });
    const code = f.google.issue(emailOperator, "operator");
    const res = await f.call("/auth/google/exchange", {
      method: "POST",
      body: { code },
    });
    expect(res.status).toBe(200);
    const token = res.body?.accessToken as string;
    expect((await f.call("/me", { token })).body).toMatchObject({
      operatorId: emailOperator,
      businessId: "platform",
      phone: null,
    });
  });

  it("la app canjea solo con su verificador; el dashboard no manda verificador", async () => {
    const f = await fixture({ preview: false });
    const verifier = Buffer.alloc(32, 6).toString("base64url");
    const code = f.google.issue(
      emailOperator,
      "operator",
      clientChallengeOf(verifier),
    );
    const call = (body: Record<string, unknown>) =>
      f.call("/auth/google/exchange", { method: "POST", body });
    expect((await call({ code })).status).toBe(401);
    expect(
      (
        await call({
          code,
          verifier: Buffer.alloc(32, 1).toString("base64url"),
        })
      ).status,
    ).toBe(401);
    expect((await call({ code, verifier })).status).toBe(200);
    const web = f.google.issue(emailOperator, "operator");
    expect((await call({ code: web, verifier })).status).toBe(401);
  });

  it("valida la forma: 400 por llaves de más o tipos", async () => {
    const f = await fixture();
    for (const body of [
      {},
      { code: 1 },
      { code: "x", extra: true },
      { code: "x", verifier: 5 },
      { code: "x", deviceLabel: "x".repeat(61) },
    ])
      expect(
        (await f.call("/auth/google/exchange", { method: "POST", body }))
          .status,
      ).toBe(400);
  });

  it("cuenta de Google nueva → signup (403 signup_required fuera de /signup) → confirmar → operator sin teléfono", async () => {
    const f = await fixture({ preview: false });
    const accountId = googleAccountId("platform", "sub-1");
    // Lo que deja el callback: prospecto sin teléfono y código `signup`.
    f.rows.set(accountId, {
      operatorId: accountId,
      phone: "",
      status: "prospecto",
      createdAt: NOW.toISOString(),
    });
    const res = await f.call("/auth/google/exchange", {
      method: "POST",
      body: { code: f.google.issue(accountId, "signup") },
    });
    expect(res.status).toBe(200);
    expect(res.body?.scope).toBe("signup");
    const token = res.body?.accessToken as string;
    const blocked = await f.call("/me", { token });
    expect(blocked.status).toBe(403);
    expect((blocked.body?.error as { code: string } | undefined)?.code).toBe(
      "signup_required",
    );
    expect(
      (
        await f.call("/signup/draft", {
          method: "PUT",
          token,
          body: {
            name: "Ana López",
            clinic: "Nutri Ana",
            priceMinor: 65_000,
            clabe: CLABE,
            holder: "Ana López",
          },
        })
      ).status,
    ).toBe(200);
    const me = await f.call("/signup/confirm", { method: "POST", token });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ operatorId: accountId, phone: null });
    // La misma sesión ya es operator (promote) y /me responde.
    const after = await f.call("/me", { token });
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({
      phone: null,
      profile: { name: "Ana López" },
    });
  });
});

describe("v1 signup", () => {
  const input = {
    name: "Ana López",
    clinic: "Nutri Ana",
    priceMinor: 65_000,
    depositMinor: 20_000,
    clabe: CLABE,
    holder: "Ana López",
  };

  it("teléfono nuevo → signup → borrador → confirmar → operator", async () => {
    const f = await fixture();
    const pair = await f.login();
    expect(pair.scope).toBe("signup");
    const token = pair.accessToken;
    expect((await f.call("/me", { token })).status).toBe(403);
    expect(
      (await f.call("/devices", { method: "POST", token, body: {} })).status,
    ).toBe(403);
    expect((await f.call("/signup/draft", { token })).body).toEqual({
      status: "prospecto",
      draft: null,
    });
    expect(
      (await f.call("/signup/confirm", { method: "POST", token })).status,
    ).toBe(409);
    const bad = await f.call("/signup/draft", {
      method: "PUT",
      token,
      body: { ...input, clabe: "002010077777777772" },
    });
    expect(bad.status).toBe(422);
    expect((bad.body?.error as { message: string } | undefined)?.message).toBe(
      "Revisa tu CLABE.",
    );
    const saved = await f.call("/signup/draft", {
      method: "PUT",
      token,
      body: input,
    });
    expect(saved.status).toBe(200);
    expect(saved.body?.draft).toMatchObject({ clabeMasked: "•••• 7771" });
    const me = await f.call("/signup/confirm", { method: "POST", token });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      phone: PHONE,
      bank: { status: "por-registrar" },
      profile: { name: "Ana López", clabeMasked: "•••• 7771" },
    });
    // Las sesiones signup suben a operator sin pedir otro código.
    const sessions = await f.call("/auth/sessions", { token });
    expect(
      (sessions.body?.items as { scope: string }[] | undefined)?.[0]?.scope,
    ).toBe("operator");
    expect(
      (await f.call("/notifications/preferences", { token })).body,
    ).toMatchObject({ paymentVerified: true });
    expect(
      (await f.call("/signup/draft", { method: "PUT", token, body: input }))
        .status,
    ).toBe(409);
    expect((await f.call("/signup/draft", { token })).body).toEqual({
      status: "activa",
      draft: null,
    });
  });
});

describe("v1 devices y preferencias", () => {
  it("registra idempotente, borra por id y cambia preferencias", async () => {
    const f = await fixture();
    const { accessToken: token } = await f.login("5599990000");
    const body = {
      expoToken: "ExpoPushToken[abcdefghijk]",
      platform: "android",
    };
    const one = await f.call("/devices", { method: "POST", token, body });
    const two = await f.call("/devices", { method: "POST", token, body });
    expect(one.body).toEqual(two.body);
    expect(one.body).not.toHaveProperty("expoToken");
    expect(f.devices.devices[0]?.businessId).toBe("platform");
    expect(
      (
        await f.call("/devices", {
          method: "POST",
          token,
          body: { ...body, platform: "pc" },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await f.call(`/devices/${one.body?.id as string}`, {
          method: "DELETE",
          token,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await f.call(`/devices/${one.body?.id as string}`, {
          method: "DELETE",
          token,
        })
      ).status,
    ).toBe(404);

    const patched = await f.call("/notifications/preferences", {
      method: "PATCH",
      token,
      body: { chargeUpdated: true },
    });
    expect(patched.body).toEqual({
      paymentVerified: true,
      planCreated: true,
      chatMessage: true,
      chargeUpdated: true,
      patientAlert: true,
    });
    expect(
      (
        await f.call("/notifications/preferences", {
          method: "PATCH",
          token,
          body: {},
        })
      ).status,
    ).toBe(422);
  });
});

describe("composición", () => {
  it("resuelve fijas a la plataforma y exige APP_OTP_SECRET", async () => {
    const { accounts } = accountsDouble();
    const operators = createOperatorResolver(business, accounts);
    expect(await operators.resolve(fixedId?.operatorId ?? "")).toEqual({
      businessId: "platform",
      phone: "5599990000",
    });
    expect(await operators.resolve("nadie")).toBeNull();
    await expect(
      composeV1Auth({
        mongo: {} as never,
        mode: "preview",
        business,
        config: { otpSecret: "corto" },
      }),
    ).rejects.toThrow("APP_OTP_SECRET");
  });
});

describe("v1 entrar con correo: usuarios de prueba (D23)", () => {
  const JUDGE = "jurado@example.com";
  const judgeId = passwordAccountId("platform", JUDGE);
  const errorCode = (body: Record<string, unknown> | undefined) =>
    (body?.error as { code: string } | undefined)?.code;

  it("GET /auth/methods dice si hay formulario de correo", async () => {
    const off = await fixture();
    expect((await off.call("/auth/methods")).body).toEqual({
      google: true,
      password: false,
    });
    const on = await fixture({ testUsers: [JUDGE] });
    const res = await on.call("/auth/methods");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ google: true, password: true });
  });

  it("sin usuarios de prueba: 404 password_login_disabled", async () => {
    const f = await fixture({ preview: false });
    const res = await f.call("/auth/password", {
      method: "POST",
      body: { email: JUDGE, password: TEST_PASSWORD },
    });
    expect(res.status).toBe(404);
    expect(errorCode(res.body)).toBe("password_login_disabled");
  });

  it("primera vez → signup → borrador → confirmar → operator; después entra directo como operator", async () => {
    const f = await fixture({ preview: false, testUsers: [JUDGE] });
    const res = await f.call("/auth/password", {
      method: "POST",
      body: {
        email: "  Jurado@Example.com ",
        password: TEST_PASSWORD,
        deviceLabel: "Chrome",
      },
    });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body ?? {}).sort()).toEqual([
      "accessExpiresAt",
      "accessToken",
      "refreshExpiresAt",
      "refreshToken",
      "scope",
    ]);
    expect(res.body?.scope).toBe("signup");
    expect(f.limiter).toHaveBeenCalledWith(
      "password.ip",
      expect.any(String),
      expect.any(Date),
    );
    expect(f.limiter).toHaveBeenCalledWith(
      "password.email",
      JUDGE,
      expect.any(Date),
    );
    expect(f.rows.get(judgeId)).toMatchObject({
      phone: "",
      status: "prospecto",
    });
    const token = res.body?.accessToken as string;
    expect(errorCode((await f.call("/me", { token })).body)).toBe(
      "signup_required",
    );
    expect(
      (
        await f.call("/signup/draft", {
          method: "PUT",
          token,
          body: {
            name: "Jurado Uno",
            clinic: "Consultorio Demo",
            priceMinor: 50_000,
            clabe: CLABE,
            holder: "Jurado Uno",
          },
        })
      ).status,
    ).toBe(200);
    const me = await f.call("/signup/confirm", { method: "POST", token });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ operatorId: judgeId, phone: null });
    expect((await f.call("/me", { token })).status).toBe(200);
    // Otra vez: ya es operadora; refresh, sesiones y salir como siempre.
    const again = await f.call("/auth/password", {
      method: "POST",
      body: { email: JUDGE, password: TEST_PASSWORD },
    });
    expect(again.body?.scope).toBe("operator");
    const second = again.body?.accessToken as string;
    expect((await f.call("/me", { token: second })).body).toMatchObject({
      operatorId: judgeId,
      phone: null,
    });
    const sessions = await f.call("/auth/sessions", { token: second });
    expect(sessions.body?.items).toHaveLength(2);
    const next = await f.call("/auth/refresh", {
      method: "POST",
      body: { refreshToken: again.body?.refreshToken },
    });
    expect(next.status).toBe(200);
    expect(next.body?.scope).toBe("operator");
    expect(
      (
        await f.call("/auth/logout", {
          method: "POST",
          token: next.body?.accessToken as string,
        })
      ).status,
    ).toBe(204);
  });

  it("correo desconocido y contraseña equivocada: el mismo 401 invalid_credentials; log sin datos y con tope", async () => {
    const f = await fixture({ preview: false, testUsers: [JUDGE] });
    const bodies = [
      { email: "nadie@example.com", password: TEST_PASSWORD },
      { email: JUDGE, password: `${TEST_PASSWORD}-otra` },
      { email: JUDGE, password: "x".repeat(201) },
      { email: JUDGE, password: "corta" },
    ];
    const answers = [];
    for (const body of bodies) {
      const res = await f.call("/auth/password", { method: "POST", body });
      expect(res.status).toBe(401);
      answers.push(res.body);
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(errorCode(answers[0])).toBe("invalid_credentials");
    expect(f.rows.size).toBe(0);
    expect(f.appSessions.rows).toHaveLength(0);
    const lines = f.log.mock.calls.map(([line]) => String(line));
    const failed = lines.filter((l) => l.includes("password_login_failed"));
    expect(failed).toEqual(["api: password_login_failed"]);
    for (const line of lines) {
      expect(line).not.toMatch(/@|scrypt|clave/);
    }
  });

  it("un correo de BUSINESS_OPERATOR_EMAILS no gana la operadora fija con contraseña", async () => {
    const fixedEmail = "ana@example.com";
    const f = await fixture({ preview: false, testUsers: [fixedEmail] });
    const res = await f.call("/auth/password", {
      method: "POST",
      body: { email: fixedEmail, password: TEST_PASSWORD },
    });
    expect(res.status).toBe(200);
    expect(res.body?.scope).toBe("signup");
    const ownId = passwordAccountId("platform", fixedEmail);
    expect(ownId).not.toBe(googleOperatorId("platform", fixedEmail));
    expect(f.appSessions.rows[0]?.operatorId).toBe(ownId);
    expect(f.rows.has(googleOperatorId("platform", fixedEmail))).toBe(false);
  });

  it("un correo de PLATFORM_CLABE_OWNER_EMAILS que entra con contraseña no puede usar la CLABE reservada (clabe_taken)", async () => {
    // El dueño de la CLABE reservada (D22) solo lo marca el login con Google
    // (correo verificado); entrar con contraseña nunca escribe esa marca.
    const ownerEmail = "duena@example.com";
    const f = await fixture({
      preview: false,
      testUsers: [ownerEmail],
      platformClabe: { sha256: clabeSha256(CLABE) },
    });
    const res = await f.call("/auth/password", {
      method: "POST",
      body: { email: ownerEmail, password: TEST_PASSWORD },
    });
    expect(res.body?.scope).toBe("signup");
    const token = res.body?.accessToken as string;
    expect(
      (
        await f.call("/signup/draft", {
          method: "PUT",
          token,
          body: {
            name: "Dueña Demo",
            clinic: "Consultorio Demo",
            priceMinor: 50_000,
            clabe: CLABE,
            holder: "Dueña Demo",
          },
        })
      ).status,
    ).toBe(200);
    const confirmed = await f.call("/signup/confirm", {
      method: "POST",
      token,
    });
    expect(confirmed.status).toBe(409);
    expect(errorCode(confirmed.body)).toBe("clabe_taken");
    const row = f.rows.get(passwordAccountId("platform", ownerEmail));
    expect(row?.status).toBe("prospecto");
    expect(row).not.toHaveProperty("platformClabeOwner");
  });

  it("enlazado (linkTo): entra como operator a la cuenta de la dueña; ella ve y cierra la sesión; no cambia CLABE ni titular", async () => {
    const OWNER = "duena@example.com";
    const ownerId = googleAccountId("platform", "sub-duena");
    const f = await fixture({
      preview: false,
      testUsers: [JUDGE],
      linkTo: { [JUDGE]: OWNER },
    });
    const login = () =>
      f.call("/auth/password", {
        method: "POST",
        body: { email: JUDGE, password: TEST_PASSWORD },
      });
    // La dueña aún no entra con Google desde que se configuró: no está lista.
    f.rows.set(ownerId, {
      operatorId: ownerId,
      phone: "",
      status: "activa",
      businessId: "c00000000000000000001",
      createdAt: NOW.toISOString(),
    });
    const early = await login();
    expect(early.status).toBe(409);
    expect(early.body).toEqual({
      error: {
        code: "linked_account_not_ready",
        message: "La cuenta de demostración aún no está lista.",
      },
    });
    expect(f.rows.has(judgeId)).toBe(false);
    // Su login con Google dejó la marca (solo el digest del jurado).
    f.links.set(testLoginLinkDigest("platform", JUDGE), ownerId);
    const res = await login();
    expect(res.status).toBe(200);
    expect(res.body?.scope).toBe("operator");
    const token = res.body?.accessToken as string;
    expect((await f.call("/me", { token })).body).toMatchObject({
      operatorId: ownerId,
      businessId: "c00000000000000000001",
    });
    expect(f.rows.has(judgeId)).toBe(false);
    for (const body of [{ clabe: CLABE }, { holder: "Otra Persona" }]) {
      const patched = await f.call("/me", { method: "PATCH", token, body });
      expect(patched.status).toBe(403);
      expect(errorCode(patched.body)).toBe("forbidden");
    }
    // La dueña ve la sesión del usuario de prueba y la puede cerrar.
    const [row] = f.appSessions.rows;
    expect(row).toMatchObject({
      operatorId: ownerId,
      scope: "operator",
      via: "password",
      label: "Usuario de prueba",
    });
    const list = await f.call("/auth/sessions", { token });
    expect(list.body?.items).toEqual([
      expect.objectContaining({
        label: "Usuario de prueba",
        scope: "operator",
      }),
    ]);
    expect(
      (
        await f.call(`/auth/sessions/${row?.id}`, {
          method: "DELETE",
          token,
        })
      ).status,
    ).toBe(204);
    expect((await f.call("/me", { token })).status).toBe(401);
  });

  it("enlazado a una operadora fija de BUSINESS_OPERATOR_EMAILS: entra a ella", async () => {
    const f = await fixture({
      preview: false,
      testUsers: [JUDGE],
      linkTo: { [JUDGE]: "ana@example.com" },
    });
    const res = await f.call("/auth/password", {
      method: "POST",
      body: { email: JUDGE, password: TEST_PASSWORD },
    });
    expect(res.body?.scope).toBe("operator");
    expect(
      (await f.call("/me", { token: res.body?.accessToken as string })).body,
    ).toMatchObject({
      operatorId: googleOperatorId("platform", "ana@example.com"),
      businessId: "platform",
    });
  });

  it("topes: 429 rate_limited por IP o por correo, sin probar la contraseña", async () => {
    const f = await fixture({ preview: false, testUsers: [JUDGE] });
    f.limiter.mockImplementation(async (bucket: string) =>
      bucket === "password.email" ? 42 : 0,
    );
    const res = await f.call("/auth/password", {
      method: "POST",
      body: { email: JUDGE, password: TEST_PASSWORD },
    });
    expect(res.status).toBe(429);
    expect(errorCode(res.body)).toBe("rate_limited");
    expect(res.headers.get("retry-after")).toBe("42");
    expect(f.appSessions.rows).toHaveLength(0);
  });

  it("valida la forma: 400 por llaves de más, tipos o correo inválido; 413 por cuerpo grande", async () => {
    const f = await fixture({ testUsers: [JUDGE] });
    for (const body of [
      {},
      { email: JUDGE },
      { password: TEST_PASSWORD },
      { email: 1, password: TEST_PASSWORD },
      { email: "no-es-correo", password: TEST_PASSWORD },
      { email: JUDGE, password: 12345678 },
      { email: JUDGE, password: TEST_PASSWORD, extra: true },
      { email: JUDGE, password: TEST_PASSWORD, deviceLabel: "x".repeat(61) },
    ])
      expect(
        (await f.call("/auth/password", { method: "POST", body })).status,
      ).toBe(400);
    expect(
      (
        await f.call("/auth/password", {
          method: "POST",
          body: { email: JUDGE, password: "x".repeat(3000) },
        })
      ).status,
    ).toBe(413);
  });

  it("sin alta abierta (sin cuentas) queda apagado", () => {
    const log = vi.fn();
    expect(
      composeTestLogin({
        business,
        log,
        config: {
          otpSecret: "o".repeat(32),
          testLoginUsers: [{ email: JUDGE, hash: "scrypt$x" }],
        },
      }),
    ).toBeUndefined();
    expect(log.mock.calls[0]?.[0]).not.toContain("@");
  });
});
