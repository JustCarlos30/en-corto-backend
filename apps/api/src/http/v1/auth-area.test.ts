import type { AddressInfo } from "node:net";
import {
  type Account,
  type AccountStore,
  memoryAppSessions,
  memoryDevices,
  memoryOtp,
  type TemplateStore,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../../index.js";
import {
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
    async setChannel() {},
    async setBank() {},
    async pendingBanks() {
      return [];
    },
  };
  return { accounts, rows };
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

async function fixture(
  over: { preview?: boolean; canSend?: boolean; hops?: number } = {},
) {
  const { accounts, rows } = accountsDouble();
  const appSessions = memoryAppSessions();
  const otp = memoryOtp();
  const devices = memoryDevices();
  const operators = createOperatorResolver(business, accounts);
  const log = vi.fn();
  const limiter = vi.fn(async () => 0);
  const v1: V1Dependencies = {
    appSessions,
    operators,
    limiter,
    ...(over.hops !== undefined ? { trustProxyHops: over.hops } : {}),
    auth: {
      otp,
      otpSecret: "o".repeat(32),
      preview: over.preview ?? true,
      canSend: over.canSend ?? false,
      identity: {
        candidates: phoneCandidates(business),
        isOperator: async (id) => (await operators.resolve(id)) !== null,
        accounts,
      },
      devices,
      log,
    },
    signup: { accounts },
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
  return { call, login, rows, otp, devices, log, limiter, appSessions };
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

  it("en live sin plantilla responde 503; con plantilla, 202 sin testCode", async () => {
    const off = await fixture({ preview: false });
    const res = await off.call("/auth/otp", {
      method: "POST",
      body: { phone: PHONE },
    });
    expect(res.status).toBe(503);
    expect((res.body?.error as { code: string } | undefined)?.code).toBe(
      "unavailable",
    );
    const on = await fixture({ preview: false, canSend: true });
    const ok = await on.call("/auth/otp", {
      method: "POST",
      body: { phone: PHONE },
    });
    expect(ok.status).toBe(202);
    expect(ok.body).not.toHaveProperty("testCode");
    expect(on.log).not.toHaveBeenCalled();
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
        config: { otpSecret: "corto", canSendOtp: false },
      }),
    ).rejects.toThrow("APP_OTP_SECRET");
  });
});
