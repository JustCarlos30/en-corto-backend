import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountStore,
  appTokenDigest,
  clientChallengeOf,
  confirmAppSignup,
  deliverNextOtp,
  exchangeCodeDigest,
  exchangeGoogleCode,
  type IdentityDeps,
  memoryAppSessions,
  memoryDevices,
  memoryOtp,
  OTP_MAX_ATTEMPTS,
  otpDigest,
  parseNotificationPatch,
  refreshAppSession,
  registerAppDevice,
  requestAppOtp,
  revokeAppSession,
  saveSignupDraft,
  signupDraft,
  verifyAppOtp,
} from "./index.js";

const now = new Date("2026-12-14T18:00:00Z");
const SECRET = "x".repeat(32);
const PHONE = "5512345678";
const CLABE = "002010077777777771";

function accountsDouble(seed: Account[] = []) {
  const rows = new Map(seed.map((a) => [a.operatorId, { ...a }]));
  const store: AccountStore = {
    touch: vi.fn(async (operatorId: string, phone: string) => {
      if (!rows.has(operatorId))
        rows.set(operatorId, {
          operatorId,
          phone,
          status: "prospecto",
          createdAt: now.toISOString(),
        });
      return "ok" as const;
    }),
    get: vi.fn(async (id: string) => rows.get(id) ?? null),
    active: vi.fn(async () => []),
    saveLead: vi.fn(async () => {}),
    saveDraft: vi.fn(async (id, draft) => {
      const row = rows.get(id);
      if (row?.status !== "prospecto") return;
      if (draft) row.draft = draft;
      else Reflect.deleteProperty(row, "draft");
    }),
    completeSignup: vi.fn(async (id, profile, businessId) => {
      const row = rows.get(id);
      if (row?.status !== "prospecto") return null;
      Object.assign(row, {
        status: "activa",
        profile,
        businessId,
        channel: "en-corto",
        bank: { status: "por-registrar" },
      });
      Reflect.deleteProperty(row, "draft");
      return { ...row };
    }),
    setChannel: vi.fn(async () => {}),
    setBank: vi.fn(async () => {}),
    pendingBanks: vi.fn(async () => []),
  };
  return { store, rows };
}

function identity(
  operators: string[] = [],
  accounts?: AccountStore,
): IdentityDeps {
  return {
    candidates: (phone) => [
      { operatorId: `id-52${phone}`, waPhone: `52${phone}` },
      { operatorId: `id-521${phone}`, waPhone: `521${phone}` },
    ],
    isOperator: async (id) => operators.includes(id),
    ...(accounts ? { accounts } : {}),
  };
}

describe("pedir código", () => {
  const base = (over = {}) => ({
    otp: memoryOtp(),
    secret: SECRET,
    preview: true,
    eligible: async () => true,
    log: vi.fn(),
    ...over,
  });

  it("en preview genera el código, lo registra enmascarado y lo devuelve", async () => {
    const deps = base();
    const result = await requestAppOtp(deps, PHONE, now);
    expect(result).toMatchObject({
      status: "accepted",
      resendAfterSeconds: 60,
      expiresAt: "2026-12-14T18:05:00.000Z",
    });
    const code = (result as { testCode: string }).testCode;
    expect(code).toMatch(/^\d{6}$/);
    expect(deps.log).toHaveBeenCalledWith(`OTP preview •••• 5678: ${code}`);
    expect(
      await deps.otp.verify(PHONE, otpDigest(SECRET, PHONE, code), now),
    ).toEqual({ status: "ok" });
  });

  it("en live el código por WhatsApp no es una forma de entrar: disabled, sin encolar (D19)", async () => {
    const deps = base({ preview: false });
    expect(await requestAppOtp(deps, PHONE, now)).toEqual({
      status: "disabled",
    });
    expect(await deps.otp.claim(now)).toBeNull();
    expect(deps.log).not.toHaveBeenCalled();
  });

  it("descarta en silencio un teléfono sin cuenta ni alta, con la misma respuesta", async () => {
    const deps = base({ eligible: async () => false });
    const result = await requestAppOtp(deps, PHONE, now);
    expect(result).toMatchObject({ status: "accepted" });
    expect(result).not.toHaveProperty("testCode");
    expect(deps.otp.rows.size).toBe(0);
  });

  it("frena el reenvío antes de un minuto", async () => {
    const deps = base();
    await requestAppOtp(deps, PHONE, now);
    expect(
      await requestAppOtp(deps, PHONE, new Date(now.getTime() + 20_000)),
    ).toEqual({ status: "throttled", retryAfterSeconds: 40 });
  });
});

describe("worker: mandar código", () => {
  it("reclama, guarda el digest y manda la plantilla una vez", async () => {
    const otp = memoryOtp();
    await otp.request(PHONE, now);
    const send = vi.fn(async () => "accepted" as const);
    const deps = { otp, sender: { send }, secret: SECRET, now: () => now };
    expect(await deliverNextOtp(deps)).toBe(true);
    expect(await deliverNextOtp(deps)).toBe(false);
    const [phone, code] = send.mock.calls[0] as unknown as [string, string];
    expect(phone).toBe(PHONE);
    expect(
      await otp.verify(PHONE, otpDigest(SECRET, PHONE, code), now),
    ).toEqual({ status: "ok" });
  });
});

describe("verificar código", () => {
  async function issued(otp = memoryOtp(), code = "123456") {
    const r = await otp.request(PHONE, now);
    if (r.status !== "queued") throw new Error();
    await otp.issue(
      r.requestId,
      otpDigest(SECRET, PHONE, code),
      now,
      new Date(now.getTime() + 60_000),
    );
    return otp;
  }

  it("abre sesión operator para una operadora activa", async () => {
    const sessions = memoryAppSessions();
    const result = await verifyAppOtp(
      {
        otp: await issued(),
        sessions,
        secret: SECRET,
        identity: identity([`id-521${PHONE}`]),
      },
      { phone: PHONE, code: "123456", label: " iPhone " },
      now,
    );
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.pair.scope).toBe("operator");
    expect(result.pair.accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sessions.rows[0]).toMatchObject({
      operatorId: `id-521${PHONE}`,
      label: "iPhone",
      accessHash: appTokenDigest(result.pair.accessToken),
    });
  });

  it("sin cuenta crea el prospecto (cuenta en el tope) y abre sesión signup", async () => {
    const { store } = accountsDouble();
    const result = await verifyAppOtp(
      {
        otp: await issued(),
        sessions: memoryAppSessions(),
        secret: SECRET,
        identity: identity([], store),
      },
      { phone: PHONE, code: "123456" },
      now,
    );
    expect(result).toMatchObject({ status: "ok", pair: { scope: "signup" } });
    expect(store.touch).toHaveBeenCalledWith(
      `id-52${PHONE}`,
      `52${PHONE}`,
      now,
    );
  });

  it("reutiliza el prospecto que ya escribió con 521", async () => {
    const { store } = accountsDouble([
      {
        operatorId: `id-521${PHONE}`,
        phone: `521${PHONE}`,
        status: "prospecto",
        createdAt: now.toISOString(),
      },
    ]);
    const sessions = memoryAppSessions();
    await verifyAppOtp(
      {
        otp: await issued(),
        sessions,
        secret: SECRET,
        identity: identity([], store),
      },
      { phone: PHONE, code: "123456" },
      now,
    );
    expect(sessions.rows[0]?.operatorId).toBe(`id-521${PHONE}`);
  });

  it("prospecto en el tope diario → limit; sin alta abierta → invalid", async () => {
    const { store } = accountsDouble();
    store.touch = vi.fn(async () => "limit" as const);
    const deps = { sessions: memoryAppSessions(), secret: SECRET };
    expect(
      await verifyAppOtp(
        { ...deps, otp: await issued(), identity: identity([], store) },
        { phone: PHONE, code: "123456" },
        now,
      ),
    ).toEqual({ status: "limit" });
    expect(
      await verifyAppOtp(
        { ...deps, otp: await issued(), identity: identity() },
        { phone: PHONE, code: "123456" },
        now,
      ),
    ).toEqual({ status: "invalid" });
    expect(deps.sessions.rows).toHaveLength(0);
  });

  it("código incorrecto descuenta intentos y bloquea", async () => {
    const otp = await issued();
    const deps = {
      otp,
      sessions: memoryAppSessions(),
      secret: SECRET,
      identity: identity([`id-52${PHONE}`]),
    };
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i++)
      expect(
        await verifyAppOtp(deps, { phone: PHONE, code: "000000" }, now),
      ).toEqual({ status: "invalid" });
    expect(
      await verifyAppOtp(deps, { phone: PHONE, code: "123456" }, now),
    ).toEqual({ status: "invalid" });
    expect(await otp.verify(PHONE, "x", now)).toEqual({ status: "locked" });
  });
});

describe("canje del código de Entrar con Google (D19)", () => {
  const CODE = Buffer.alloc(32, 3).toString("base64url");
  const VERIFIER = Buffer.alloc(32, 9).toString("base64url");
  type Take = {
    operatorId: string;
    identity: string;
    scope: "operator" | "signup";
  };
  /** Un código emitido; `takeExchange` aplica las reglas del store de Mongo. */
  function fixture(issued: Take & { challenge?: string }) {
    let used = false;
    const store = {
      takeExchange: vi.fn(
        async (hash: string, challenge: string | undefined, at: Date) => {
          if (
            used ||
            hash !== exchangeCodeDigest(CODE) ||
            challenge !== issued.challenge ||
            at.getTime() >= now.getTime() + 60_000
          )
            return null;
          used = true;
          const { challenge: _, ...rest } = issued;
          return rest;
        },
      ),
    };
    return { store, sessions: memoryAppSessions() };
  }
  const op = {
    operatorId: "op-1",
    identity: "sub-1",
    scope: "operator" as const,
  };

  it("abre sesión operator con el teléfono del registro, una sola vez", async () => {
    const f = fixture(op);
    const deps = {
      ...f,
      resolve: async () => ({ phone: PHONE }),
    };
    const result = await exchangeGoogleCode(
      deps,
      { code: CODE, label: "Web" },
      now,
    );
    expect(result).toMatchObject({ status: "ok", pair: { scope: "operator" } });
    const pair = result.status === "ok" ? result.pair : undefined;
    expect(
      await f.sessions.access(appTokenDigest(pair?.accessToken ?? ""), now),
    ).toMatchObject({ operatorId: "op-1", phone: PHONE, scope: "operator" });
    expect(await exchangeGoogleCode(deps, { code: CODE }, now)).toEqual({
      status: "invalid",
    });
  });

  it("alta con Google: sesión signup sin teléfono; operadora retirada no entra", async () => {
    const f = fixture({ ...op, scope: "signup" });
    const result = await exchangeGoogleCode(
      { ...f, resolve: async () => null },
      { code: CODE },
      now,
    );
    expect(result).toMatchObject({ status: "ok", pair: { scope: "signup" } });
    const pair = result.status === "ok" ? result.pair : undefined;
    expect(
      await f.sessions.access(appTokenDigest(pair?.accessToken ?? ""), now),
    ).toMatchObject({ phone: "", scope: "signup" });
    const gone = fixture(op);
    expect(
      await exchangeGoogleCode(
        { ...gone, resolve: async () => null },
        { code: CODE },
        now,
      ),
    ).toEqual({ status: "invalid" });
  });

  it("con reto de la app exige el verificador correcto; sin reto no acepta verificador", async () => {
    const app = fixture({ ...op, challenge: clientChallengeOf(VERIFIER) });
    const deps = { ...app, resolve: async () => ({ phone: "" }) };
    expect(await exchangeGoogleCode(deps, { code: CODE }, now)).toEqual({
      status: "invalid",
    });
    expect(
      await exchangeGoogleCode(
        deps,
        { code: CODE, verifier: Buffer.alloc(32, 1).toString("base64url") },
        now,
      ),
    ).toEqual({ status: "invalid" });
    // Un intento fallido no quema el código.
    expect(
      await exchangeGoogleCode(deps, { code: CODE, verifier: VERIFIER }, now),
    ).toMatchObject({ status: "ok" });
    const web = fixture(op);
    expect(
      await exchangeGoogleCode(
        { ...web, resolve: async () => ({ phone: PHONE }) },
        { code: CODE, verifier: VERIFIER },
        now,
      ),
    ).toEqual({ status: "invalid" });
  });

  it("rechaza formas inválidas y códigos vencidos sin abrir nada", async () => {
    const f = fixture(op);
    const deps = { ...f, resolve: async () => ({ phone: PHONE }) };
    for (const code of ["", "corto", `${CODE}x`])
      expect(await exchangeGoogleCode(deps, { code }, now)).toEqual({
        status: "invalid",
      });
    expect(
      await exchangeGoogleCode(deps, { code: CODE, verifier: "corto" }, now),
    ).toEqual({ status: "invalid" });
    expect(
      await exchangeGoogleCode(
        deps,
        { code: CODE },
        new Date(now.getTime() + 60_000),
      ),
    ).toEqual({ status: "invalid" });
  });
});

describe("renovar y revocar", () => {
  it("rota una vez; el refresh reusado tumba la familia", async () => {
    const sessions = memoryAppSessions();
    const otp = memoryOtp();
    const r = await otp.request(PHONE, now);
    if (r.status !== "queued") throw new Error();
    await otp.issue(
      r.requestId,
      otpDigest(SECRET, PHONE, "111111"),
      now,
      new Date(now.getTime() + 1000),
    );
    const opened = await verifyAppOtp(
      { otp, sessions, secret: SECRET, identity: identity([`id-52${PHONE}`]) },
      { phone: PHONE, code: "111111" },
      now,
    );
    if (opened.status !== "ok") throw new Error();
    const later = new Date(now.getTime() + 60_000);
    const rotated = await refreshAppSession(
      sessions,
      opened.pair.refreshToken,
      later,
    );
    if (rotated.status !== "ok") throw new Error();
    expect(rotated.pair.refreshToken).not.toBe(opened.pair.refreshToken);
    expect(
      await refreshAppSession(sessions, opened.pair.refreshToken, later),
    ).toEqual({ status: "invalid" });
    expect(
      await sessions.access(appTokenDigest(rotated.pair.accessToken), later),
    ).toBeNull();
    expect(await refreshAppSession(sessions, "nope", later)).toEqual({
      status: "invalid",
    });
  });

  it("revocar borra los dispositivos de esa sesión", async () => {
    const sessions = memoryAppSessions();
    const devices = memoryDevices();
    const id = await sessions.open({
      operatorId: "op",
      phone: PHONE,
      scope: "operator",
      accessHash: "a",
      refreshHash: "b",
      now,
      accessExpiresAt: new Date(now.getTime() + 1000),
      refreshExpiresAt: new Date(now.getTime() + 2000),
    });
    await devices.register({
      operatorId: "op",
      businessId: "c1",
      platform: "ios",
      expoToken: "ExponentPushToken[abcdefghijk]",
      sessionId: id,
      now,
    });
    expect(await revokeAppSession({ sessions, devices }, id, "otra", now)).toBe(
      "none",
    );
    expect(devices.devices).toHaveLength(1);
    expect(await revokeAppSession({ sessions, devices }, id, "op", now)).toBe(
      "revoked",
    );
    expect(devices.devices).toHaveLength(0);
  });
});

describe("alta desde la app", () => {
  const input = {
    name: "Ana López",
    clinic: "Nutri Ana",
    priceMinor: 65_000,
    depositMinor: 20_000,
    clabe: CLABE,
    holder: "Ana López",
  };
  const prospect: Account = {
    operatorId: "p1",
    phone: `52${PHONE}`,
    status: "prospecto",
    createdAt: now.toISOString(),
  };

  it("valida con parseSignup, guarda el borrador enmascarado y confirma", async () => {
    const { store } = accountsDouble([prospect]);
    expect(await signupDraft(store, "p1")).toEqual({
      status: "prospecto",
      draft: null,
    });
    expect(
      await saveSignupDraft(store, "p1", {
        ...input,
        clabe: "002010077777777772",
      }),
    ).toEqual({ status: "invalid", message: "Revisa tu CLABE." });
    expect(
      await saveSignupDraft(store, "p1", { ...input, depositMinor: 70_000 }),
    ).toMatchObject({ status: "invalid" });
    expect(
      await saveSignupDraft(store, "p1", { ...input, priceMinor: 50 }),
    ).toEqual({
      status: "invalid",
      message: "Revisa el precio de la consulta.",
    });
    expect(
      await saveSignupDraft(store, "p1", { ...input, extra: 1 }),
    ).toMatchObject({ status: "invalid" });
    const saved = await saveSignupDraft(store, "p1", input);
    expect(saved).toEqual({
      status: "saved",
      draft: {
        name: "Ana López",
        clinic: "Nutri Ana",
        priceMinor: 65_000,
        depositMinor: 20_000,
        clabeMasked: "•••• 7771",
        holder: "Ana López",
      },
    });
    expect((await signupDraft(store, "p1")).draft?.clabeMasked).toBe(
      "•••• 7771",
    );

    const sessions = memoryAppSessions();
    await sessions.open({
      operatorId: "p1",
      phone: PHONE,
      scope: "signup",
      accessHash: "a",
      refreshHash: "b",
      now,
      accessExpiresAt: new Date(now.getTime() + 1000),
      refreshExpiresAt: new Date(now.getTime() + 2000),
    });
    const onActivated = vi.fn();
    const me = await confirmAppSignup(
      { accounts: store, sessions, onActivated },
      "p1",
      now,
    );
    expect(me).toMatchObject({
      operatorId: "p1",
      phone: PHONE,
      bank: { status: "por-registrar" },
      channel: "en-corto",
      profile: { clabeMasked: "•••• 7771" },
    });
    expect(me?.businessId).toMatch(/^c[0-9a-f]{20}$/);
    expect(onActivated).toHaveBeenCalledOnce();
    expect((await sessions.access("a", now))?.scope).toBe("operator");
    // Ya activa: ni otro borrador ni otra confirmación.
    expect(
      await confirmAppSignup({ accounts: store, sessions }, "p1", now),
    ).toBeNull();
    expect(await saveSignupDraft(store, "p1", input)).toEqual({
      status: "conflict",
    });
    expect(await signupDraft(store, "p1")).toEqual({
      status: "activa",
      draft: null,
    });
  });

  it("sin borrador no confirma", async () => {
    const { store } = accountsDouble([prospect]);
    expect(
      await confirmAppSignup(
        { accounts: store, sessions: memoryAppSessions() },
        "p1",
        now,
      ),
    ).toBeNull();
  });
});

describe("dispositivos y preferencias", () => {
  it("registra por token sin devolverlo y rechaza datos inválidos", async () => {
    const devices = memoryDevices();
    const caller = { operatorId: "op", businessId: "c1", sessionId: "s1" };
    const token = "ExpoPushToken[abcdefghijk]";
    const one = await registerAppDevice(
      devices,
      caller,
      { expoToken: token, platform: "ios" },
      now,
    );
    const two = await registerAppDevice(
      devices,
      caller,
      { expoToken: token, platform: "ios" },
      now,
    );
    expect(one).toEqual(two);
    expect(one).toEqual({
      status: "ok",
      device: {
        id: expect.any(String),
        platform: "ios",
        createdAt: now.toISOString(),
      },
    });
    expect(devices.devices[0]?.sessionId).toBe("s1");
    for (const bad of [
      { expoToken: "nope", platform: "ios" },
      { expoToken: token, platform: "windows" },
      { expoToken: token, platform: "ios", extra: true },
    ])
      expect((await registerAppDevice(devices, caller, bad, now)).status).toBe(
        "invalid",
      );
  });

  it("valida el cambio de preferencias", () => {
    expect(parseNotificationPatch({ chargeUpdated: true })).toEqual({
      chargeUpdated: true,
    });
    expect(typeof parseNotificationPatch({})).toBe("string");
    expect(typeof parseNotificationPatch({ chargeUpdated: "si" })).toBe(
      "string",
    );
    expect(typeof parseNotificationPatch({ otra: true })).toBe("string");
  });
});
