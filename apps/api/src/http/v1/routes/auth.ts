// /v1 · Entrar: Google (canje del código del callback, D19), correo y
// contraseña solo para usuarios de prueba (D23) o, solo en preview, código por
// WhatsApp; tokens opacos y sesiones (DECISIONS.md D1-D3).
// Contrato: docs/api/openapi.yaml. Las reglas viven en los casos de uso de
// @encorto/application (app-auth.ts); aquí solo se valida la forma y se responde.
import {
  type DeviceStore,
  exchangeGoogleCode,
  type IdentityDeps,
  identifyAppPhone,
  normalizePhone,
  normalizeTestEmail,
  type OtpStore,
  type PasswordLoginDeps,
  passwordLogin,
  refreshAppSession,
  requestAppOtp,
  revokeAppSession,
  TEST_PASSWORD_MAX,
  validAppToken,
  validOtpCode,
  validTestEmail,
  validTestPassword,
  verifyAppOtp,
  type WebLoginStore,
} from "@encorto/application";
import {
  clientIp,
  forwardedFor,
  proxyFallbackWarning,
  warnAtMostEvery,
} from "../../client-ip.js";
import { V1Error } from "../errors.js";
import { need, readJson, send, throttle } from "../http.js";
import { operation, type V1Context, type V1Operation } from "../types.js";

/** Deps de este recurso (`deps.v1.auth`). */
export type AuthDeps = {
  otp: OtpStore;
  /** APP_OTP_SECRET (HMAC del código). */
  otpSecret: string;
  /**
   * TEMPLATE_TEST_MODE=preview: el código vuelve en `testCode`. En live el
   * código por WhatsApp no es una forma de entrar: 410 `otp_disabled` (D19).
   */
  preview: boolean;
  /** Códigos de canje de Entrar con Google; sin esto, el canje es 501. */
  google?: Pick<WebLoginStore, "takeExchange">;
  /**
   * Entrar con correo, solo usuarios de prueba (TEST_LOGIN_USERS, D23). Sin
   * esto (ningún usuario o sin alta abierta), 404 `password_login_disabled`.
   */
  password?: Omit<PasswordLoginDeps, "sessions" | "resolve"> & {
    /** Una línea sin datos personales por intento fallido (con tope). */
    failed?: () => void;
  };
  /** Teléfono → operadora activa o prospecto (alta abierta). */
  identity: IdentityDeps;
  /** Para borrar el push de la sesión que se cierra. */
  devices?: DeviceStore;
  log?: (line: string) => void;
};

/** Cuerpo con exactamente esas llaves (additionalProperties: false). */
function only(
  body: Record<string, unknown>,
  allowed: readonly string[],
): Record<string, unknown> {
  if (Object.keys(body).some((k) => !allowed.includes(k)))
    throw new V1Error("bad_request");
  return body;
}

/** Teléfono de 10 dígitos; acepta +52/521 y los quita. */
function bodyPhone(value: unknown): string {
  const phone =
    typeof value === "string" && /^\+?\d{10,13}$/.test(value)
      ? normalizePhone(value)
      : null;
  if (!phone) throw new V1Error("bad_request", "Teléfono de 10 dígitos.");
  return phone;
}

/** Live: entrar es con Google; el código por WhatsApp solo existe en preview. */
function otpOnlyInPreview(auth: AuthDeps) {
  if (!auth.preview) throw new V1Error("otp_disabled");
}

/** IP del cliente detrás de CloudFront + ALB (TRUST_PROXY_HOPS), para los topes. */
const peer = (ctx: Pick<V1Context, "req" | "deps">) =>
  clientIp(
    ctx.req,
    ctx.deps.trustProxyHops ?? 0,
    proxyFallbackWarning(ctx.deps.trustProxyHops ?? 0, ctx.deps.auth?.log),
  );

/**
 * Tope por IP de los códigos. Al pasarse deja una línea (a lo más una por
 * minuto, sin la IP): si mucha gente lo ve a la vez, TRUST_PROXY_HOPS no
 * corresponde con los proxies reales y todos comparten la misma IP.
 */
async function throttleOtpIp(ctx: V1Context) {
  try {
    await throttle(ctx, "otp.ip", peer(ctx));
  } catch (error) {
    if (error instanceof V1Error && error.code === "rate_limited")
      warnAtMostEvery(
        "otp.ip",
        `Tope por IP de códigos alcanzado (otp.ip, 20/h) con TRUST_PROXY_HOPS=${ctx.deps.trustProxyHops ?? 0} y ${forwardedFor(ctx.req).length} entrada(s) en X-Forwarded-For. Si les pasa a muchos usuarios a la vez, revisa TRUST_PROXY_HOPS (CloudFront + ALB = 2).`,
        ctx.deps.auth?.log,
        ctx.clock.date().getTime(),
        60_000,
      );
    throw error;
  }
}

// POST /v1/auth/otp
const requestOtp = operation<"public">({
  operationId: "requestOtp",
  method: "POST",
  path: "/auth/otp",
  auth: "public",
  handler: async (ctx) => {
    const auth = need(ctx.deps.auth);
    otpOnlyInPreview(auth);
    const body = only(await readJson(ctx), ["phone"]);
    const phone = bodyPhone(body.phone);
    await throttleOtpIp(ctx);
    await throttle(ctx, "otp.phone", phone);
    const now = ctx.clock.date();
    const result = await requestAppOtp(
      {
        otp: auth.otp,
        secret: auth.otpSecret,
        preview: auth.preview,
        eligible: async (p, at) =>
          (await identifyAppPhone(auth.identity, p, at, { touch: false }))
            .status !== "none",
        ...(auth.log ? { log: auth.log } : {}),
      },
      phone,
      now,
    );
    if (result.status === "disabled") throw new V1Error("otp_disabled");
    if (result.status === "unavailable") throw new V1Error("unavailable");
    if (result.status === "throttled")
      throw new V1Error("rate_limited", undefined, {
        "retry-after": String(result.retryAfterSeconds),
      });
    const { status: _, ...payload } = result;
    send(ctx, 202, payload);
  },
});

// POST /v1/auth/otp/verify
const verifyOtp = operation<"public">({
  operationId: "verifyOtp",
  method: "POST",
  path: "/auth/otp/verify",
  auth: "public",
  handler: async (ctx) => {
    const auth = need(ctx.deps.auth);
    otpOnlyInPreview(auth);
    const body = only(await readJson(ctx), ["phone", "code", "deviceLabel"]);
    const phone = bodyPhone(body.phone);
    if (!validOtpCode(body.code))
      throw new V1Error("bad_request", "El código tiene 6 dígitos.");
    const label = body.deviceLabel;
    if (label !== undefined && (typeof label !== "string" || label.length > 60))
      throw new V1Error("bad_request");
    await throttle(ctx, "otp.verify", phone);
    const result = await verifyAppOtp(
      {
        otp: auth.otp,
        sessions: ctx.deps.appSessions,
        secret: auth.otpSecret,
        identity: auth.identity,
      },
      { phone, code: body.code, ...(label ? { label } : {}) },
      ctx.clock.date(),
    );
    if (result.status === "invalid")
      throw new V1Error(
        "unauthorized",
        "Código incorrecto o vencido. Pide otro.",
      );
    // Prospecto que pasó el tope diario del alta (ADR 0017).
    if (result.status === "limit")
      throw new V1Error("rate_limited", undefined, { "retry-after": "3600" });
    send(ctx, 200, result.pair);
  },
});

// POST /v1/auth/google/exchange
const exchangeGoogleLogin = operation<"public">({
  operationId: "exchangeGoogleLogin",
  method: "POST",
  path: "/auth/google/exchange",
  auth: "public",
  handler: async (ctx) => {
    const google = need(ctx.deps.auth?.google);
    const body = only(await readJson(ctx), ["code", "verifier", "deviceLabel"]);
    if (typeof body.code !== "string" || body.code.length > 128)
      throw new V1Error("bad_request");
    const verifier = body.verifier;
    if (
      verifier !== undefined &&
      (typeof verifier !== "string" || verifier.length > 128)
    )
      throw new V1Error("bad_request");
    const label = body.deviceLabel;
    if (label !== undefined && (typeof label !== "string" || label.length > 60))
      throw new V1Error("bad_request");
    await throttle(ctx, "google.exchange", peer(ctx));
    const result = await exchangeGoogleCode(
      {
        store: google,
        sessions: ctx.deps.appSessions,
        resolve: (id) => ctx.deps.operators.resolve(id),
      },
      {
        code: body.code,
        ...(verifier !== undefined ? { verifier } : {}),
        ...(label ? { label } : {}),
      },
      ctx.clock.date(),
    );
    if (result.status !== "ok")
      throw new V1Error(
        "unauthorized",
        "El inicio de sesión venció. Vuelve a entrar con Google.",
      );
    send(ctx, 200, result.pair);
  },
});

// GET /v1/auth/methods
const authMethods = operation<"public">({
  operationId: "authMethods",
  method: "GET",
  path: "/auth/methods",
  auth: "public",
  handler: async (ctx) => {
    send(ctx, 200, {
      google: Boolean(ctx.deps.auth?.google),
      password: Boolean(ctx.deps.auth?.password),
    });
  },
});

/** Cuerpo de /auth/password: correo + contraseña caben de sobra en 2 KiB. */
const PASSWORD_BODY_LIMIT = 2048;

// POST /v1/auth/password
const passwordLoginOp = operation<"public">({
  operationId: "passwordLogin",
  method: "POST",
  path: "/auth/password",
  auth: "public",
  handler: async (ctx) => {
    const password = ctx.deps.auth?.password;
    if (!password) throw new V1Error("password_login_disabled");
    const body = only(await readJson(ctx, PASSWORD_BODY_LIMIT), [
      "email",
      "password",
      "deviceLabel",
    ]);
    const email =
      typeof body.email === "string" ? normalizeTestEmail(body.email) : null;
    if (!email || !validTestEmail(email))
      throw new V1Error("bad_request", "Escribe tu correo.");
    if (
      typeof body.password !== "string" ||
      body.password.length > TEST_PASSWORD_MAX * 2
    )
      throw new V1Error("bad_request");
    const label = body.deviceLabel;
    if (label !== undefined && (typeof label !== "string" || label.length > 60))
      throw new V1Error("bad_request");
    await throttle(ctx, "password.ip", peer(ctx));
    await throttle(ctx, "password.email", email);
    // Fuera del largo permitido nunca coincide: misma respuesta que una
    // contraseña equivocada (sin scrypt de 200+ caracteres).
    const result = validTestPassword(body.password)
      ? await passwordLogin(
          {
            ...password,
            sessions: ctx.deps.appSessions,
            resolve: (id) => ctx.deps.operators.resolve(id),
          },
          {
            email,
            password: body.password,
            ...(label ? { label } : {}),
          },
          ctx.clock.date(),
        )
      : ({ status: "invalid" } as const);
    if (result.status === "limit")
      throw new V1Error("rate_limited", undefined, { "retry-after": "3600" });
    if (result.status === "not_ready")
      throw new V1Error("linked_account_not_ready");
    if (result.status !== "ok") {
      password.failed?.();
      throw new V1Error("invalid_credentials");
    }
    send(ctx, 200, result.pair);
  },
});

// POST /v1/auth/refresh
const refreshSession = operation<"public">({
  operationId: "refreshSession",
  method: "POST",
  path: "/auth/refresh",
  auth: "public",
  handler: async (ctx) => {
    const body = only(await readJson(ctx), ["refreshToken"]);
    if (!validAppToken(body.refreshToken)) throw new V1Error("unauthorized");
    // El refresh es de un solo uso: el tope va por cliente (IP).
    await throttle(ctx, "refresh", peer(ctx));
    const result = await refreshAppSession(
      ctx.deps.appSessions,
      body.refreshToken,
      ctx.clock.date(),
    );
    if (result.status !== "ok") throw new V1Error("unauthorized");
    send(ctx, 200, result.pair);
  },
});

// POST /v1/auth/logout
const logout = operation<"phone">({
  operationId: "logout",
  method: "POST",
  path: "/auth/logout",
  auth: "phone",
  handler: async (ctx) => {
    // Con la cookie de sesión del dashboard no hay sesión de la app que cerrar.
    if (ctx.caller.sessionId)
      await revokeAppSession(
        {
          sessions: ctx.deps.appSessions,
          ...(ctx.deps.auth?.devices ? { devices: ctx.deps.auth.devices } : {}),
        },
        ctx.caller.sessionId,
        ctx.caller.operatorId,
        ctx.clock.date(),
      );
    send(ctx, 204);
  },
});

// GET /v1/auth/sessions
const listSessions = operation<"phone">({
  operationId: "listSessions",
  method: "GET",
  path: "/auth/sessions",
  auth: "phone",
  handler: async (ctx) => {
    const sessions = await ctx.deps.appSessions.list(
      ctx.caller.operatorId,
      ctx.clock.date(),
    );
    send(ctx, 200, {
      items: sessions.map((s) => ({
        id: s.id,
        scope: s.scope,
        ...(s.label ? { label: s.label } : {}),
        createdAt: s.createdAt,
        lastUsedAt: s.lastUsedAt,
        current: s.id === ctx.caller.sessionId,
      })),
    });
  },
});

// DELETE /v1/auth/sessions/{id}
const revokeSession = operation<"phone">({
  operationId: "revokeSession",
  method: "DELETE",
  path: "/auth/sessions/{id}",
  auth: "phone",
  handler: async (ctx) => {
    const result = await revokeAppSession(
      {
        sessions: ctx.deps.appSessions,
        ...(ctx.deps.auth?.devices ? { devices: ctx.deps.auth.devices } : {}),
      },
      ctx.params.id ?? "",
      ctx.caller.operatorId,
      ctx.clock.date(),
    );
    if (result === "none") throw new V1Error("not_found");
    send(ctx, 204);
  },
});

export const authOperations: V1Operation[] = [
  requestOtp,
  verifyOtp,
  exchangeGoogleLogin,
  authMethods,
  passwordLoginOp,
  refreshSession,
  logout,
  listSessions,
  revokeSession,
];
