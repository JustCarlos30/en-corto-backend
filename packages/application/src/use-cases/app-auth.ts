import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import {
  APP_ACCESS_MS,
  APP_REFRESH_MS,
  type AppSessionScope,
  OTP_LENGTH,
  OTP_MS,
  OTP_RESEND_MS,
  validAppToken,
  validOtpCode,
} from "@encorto/domain";
import type { AccountStore } from "../ports/account-store.js";
import type { AppSessionStore } from "../ports/app-session-store.js";
import type { DeviceStore } from "../ports/device-store.js";
import type { OtpStore } from "../ports/otp-store.js";
import type { WebLoginStore } from "../ports/web-login.js";
import {
  normalizeTestEmail,
  TEST_LOGIN_SESSION_LABEL,
  verifyTestPassword,
} from "./test-login.js";
import {
  clientChallengeOf,
  exchangeCodeDigest,
  validClientVerifier,
  validExchangeCode,
} from "./web-login.js";

// Entrar a la app (docs/api/DECISIONS.md, D1, D2 y D19): Google (código de
// canje del callback) o, solo en preview, código de WhatsApp con `testCode`
// → par de tokens opacos. El store solo ve digests.

/** Digest SHA-256 (hex) con el que se guardan access y refresh. */
export const appTokenDigest = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** Token opaco nuevo: 32 bytes en base64url (43 caracteres). */
export const newAppToken = () => randomBytes(32).toString("base64url");

/**
 * HMAC del código atado al teléfono: el mismo código para otro teléfono no
 * coincide, y un volcado de la colección no permite probar los 10^6 códigos
 * sin el secreto.
 */
export function otpDigest(secret: string, phone: string, code: string) {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["encorto.app.otp.v1", phone, code]))
    .digest("hex");
}

/** Código de 6 dígitos con un generador criptográfico. */
export const newOtpCode = () =>
  String(randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, "0");

/** «•••• 5678»: el teléfono nunca entra completo al log. */
export const maskPhone = (phone: string) => `•••• ${phone.slice(-4)}`;

/** Secreto del HMAC del código: 32+ bytes (APP_OTP_SECRET). */
export const validOtpSecret = (secret: unknown): secret is string =>
  typeof secret === "string" && Buffer.byteLength(secret.trim()) >= 32;

export type TokenPair = {
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
  scope: AppSessionScope;
};

function nextPair(now: Date) {
  const accessToken = newAppToken();
  const refreshToken = newAppToken();
  const accessExpiresAt = new Date(now.getTime() + APP_ACCESS_MS);
  const refreshExpiresAt = new Date(now.getTime() + APP_REFRESH_MS);
  return {
    tokens: { accessToken, refreshToken, accessExpiresAt, refreshExpiresAt },
    hashes: {
      accessHash: appTokenDigest(accessToken),
      refreshHash: appTokenDigest(refreshToken),
      accessExpiresAt,
      refreshExpiresAt,
    },
  };
}

const view = (
  t: ReturnType<typeof nextPair>["tokens"],
  scope: AppSessionScope,
): TokenPair => ({
  accessToken: t.accessToken,
  accessExpiresAt: t.accessExpiresAt.toISOString(),
  refreshToken: t.refreshToken,
  refreshExpiresAt: t.refreshExpiresAt.toISOString(),
  scope,
});

// ── Pedir código ────────────────────────────────────────────────────────────

export type RequestOtpDeps = {
  otp: OtpStore;
  secret: string;
  /**
   * TEMPLATE_TEST_MODE=preview: el api genera el código y lo devuelve. En live
   * el código por WhatsApp ya no es una forma de entrar (D19): `disabled`.
   */
  preview: boolean;
  /**
   * ¿Vale la pena mandarle un código? (operadora o alta abierta). false = se
   * descarta en silencio con la misma respuesta 202.
   */
  eligible: (phone: string, now: Date) => Promise<boolean>;
  log?: (line: string) => void;
};

export type RequestOtpResult =
  | {
      status: "accepted";
      expiresAt: string;
      resendAfterSeconds: number;
      testCode?: string;
    }
  | { status: "throttled"; retryAfterSeconds: number }
  | { status: "unavailable" }
  /** Live: se entra con Google (D19). */
  | { status: "disabled" };

export async function requestAppOtp(
  deps: RequestOtpDeps,
  phone: string,
  now: Date,
): Promise<RequestOtpResult> {
  if (!deps.preview) return { status: "disabled" };
  const accepted = {
    status: "accepted" as const,
    expiresAt: new Date(now.getTime() + OTP_MS).toISOString(),
    resendAfterSeconds: Math.ceil(OTP_RESEND_MS / 1000),
  };
  if (!(await deps.eligible(phone, now))) return accepted;
  const request = await deps.otp.request(phone, now);
  if (request.status === "throttled") return request;
  // Preview: nadie manda WhatsApp; el código sale en log y respuesta.
  const code = newOtpCode();
  const issued = await deps.otp.issue(
    request.requestId,
    otpDigest(deps.secret, phone, code),
    now,
    new Date(now.getTime() + OTP_MS),
  );
  if (!issued) return { status: "unavailable" };
  (deps.log ?? console.info)(`OTP preview ${maskPhone(phone)}: ${code}`);
  return { ...accepted, testCode: code };
}

// ── Verificar código ────────────────────────────────────────────────────────

export type AppIdentity =
  | { status: "operator"; operatorId: string }
  | { status: "signup"; operatorId: string }
  /** Prospecto que pasó el tope diario (ADR 0017). */
  | { status: "limit" }
  | { status: "none" };

export type IdentityDeps = {
  /**
   * operatorIds posibles para el teléfono (10 dígitos), con el número tal
   * como lo guarda WhatsApp (`52…`, `521…`). El primero es el canónico.
   */
  candidates: (phone: string) => { operatorId: string; waPhone: string }[];
  /** Operadora activa (fija o cuenta), revalidada contra el registro. */
  isOperator: (operatorId: string) => Promise<boolean>;
  /** Alta abierta (BUSINESS_SIGNUP=on); sin esto solo entran operadoras. */
  accounts?: AccountStore;
};

/** Teléfono → operadora activa, prospecto (alta) o nadie. */
export async function identifyAppPhone(
  deps: IdentityDeps,
  phone: string,
  now: Date,
  options: { touch: boolean },
): Promise<AppIdentity> {
  const candidates = deps.candidates(phone);
  for (const c of candidates)
    if (await deps.isOperator(c.operatorId))
      return { status: "operator", operatorId: c.operatorId };
  const accounts = deps.accounts;
  const first = candidates[0];
  if (!accounts || !first) return { status: "none" };
  // Prospecto que ya escribió por WhatsApp con otra forma del número.
  let chosen = first;
  for (const c of candidates) {
    const found = await accounts.get(c.operatorId);
    if (found?.status === "prospecto") {
      chosen = c;
      break;
    }
  }
  if (!options.touch)
    return { status: "signup", operatorId: chosen.operatorId };
  // Mismo tope que el alta por chat: cuenta como un mensaje del prospecto.
  const gate = await accounts.touch(chosen.operatorId, chosen.waPhone, now);
  return gate === "limit"
    ? { status: "limit" }
    : { status: "signup", operatorId: chosen.operatorId };
}

export type VerifyOtpDeps = {
  otp: OtpStore;
  sessions: AppSessionStore;
  secret: string;
  identity: IdentityDeps;
};

export type VerifyOtpResult =
  | { status: "ok"; pair: TokenPair }
  | { status: "invalid" }
  | { status: "limit" };

export async function verifyAppOtp(
  deps: VerifyOtpDeps,
  input: { phone: string; code: string; label?: string },
  now: Date,
): Promise<VerifyOtpResult> {
  if (!validOtpCode(input.code)) return { status: "invalid" };
  const check = await deps.otp.verify(
    input.phone,
    otpDigest(deps.secret, input.phone, input.code),
    now,
  );
  if (check.status !== "ok") return { status: "invalid" };
  const who = await identifyAppPhone(deps.identity, input.phone, now, {
    touch: true,
  });
  if (who.status === "none") return { status: "invalid" };
  if (who.status === "limit") return { status: "limit" };
  const scope: AppSessionScope = who.status;
  const { tokens, hashes } = nextPair(now);
  const label = input.label?.trim().slice(0, 60);
  await deps.sessions.open({
    operatorId: who.operatorId,
    phone: input.phone,
    scope,
    ...(label ? { label } : {}),
    ...hashes,
    now,
  });
  return { status: "ok", pair: view(tokens, scope) };
}

// ── Entrar con Google: canje del código del callback (D19) ─────────────────

export type GoogleExchangeDeps = {
  store: Pick<WebLoginStore, "takeExchange">;
  sessions: AppSessionStore;
  /** Operadora activa → su teléfono ("" si entra solo con Google); null si no. */
  resolve: (operatorId: string) => Promise<{ phone: string } | null>;
};

/**
 * Cambia el código de un solo uso del callback por un par de tokens. Con reto
 * de la app, el verificador tiene que coincidir; sin reto (dashboard), no se
 * acepta verificador. La operadora se revalida aquí: si dejó de serlo entre
 * el callback y el canje, no entra.
 */
export async function exchangeGoogleCode(
  deps: GoogleExchangeDeps,
  input: { code: string; verifier?: string; label?: string },
  now: Date,
): Promise<{ status: "ok"; pair: TokenPair } | { status: "invalid" }> {
  if (!validExchangeCode(input.code)) return { status: "invalid" };
  if (input.verifier !== undefined && !validClientVerifier(input.verifier))
    return { status: "invalid" };
  const taken = await deps.store.takeExchange(
    exchangeCodeDigest(input.code),
    input.verifier === undefined
      ? undefined
      : clientChallengeOf(input.verifier),
    now,
  );
  if (!taken) return { status: "invalid" };
  const found = await deps.resolve(taken.operatorId);
  // Un alta que se confirmó entre el callback y el canje ya es operadora.
  const scope: AppSessionScope = found ? "operator" : taken.scope;
  if (scope === "operator" && !found) return { status: "invalid" };
  const { tokens, hashes } = nextPair(now);
  const label = input.label?.trim().slice(0, 60);
  await deps.sessions.open({
    operatorId: taken.operatorId,
    // Alta con Google: sin teléfono verificado.
    phone: found?.phone ?? "",
    scope,
    ...(label ? { label } : {}),
    ...hashes,
    now,
  });
  return { status: "ok", pair: view(tokens, scope) };
}

// ── Entrar con correo (solo usuarios de prueba, D23) ────────────────────────

export type TestLoginUser = {
  email: string;
  hash: string;
  /**
   * Correo verificado de Google de la cuenta a la que entra (D23). Sin él,
   * el usuario de prueba tiene su propia cuenta.
   */
  linkTo?: string;
};

export type PasswordLoginDeps = {
  /** TEST_LOGIN_USERS (al menos uno; correos en minúsculas). */
  users: readonly TestLoginUser[];
  /** Cuentas (BUSINESS_SIGNUP=on): el prospecto y la cuenta activa. */
  accounts: AccountStore;
  sessions: AppSessionStore;
  /** `passwordAccountId(BUSINESS_ID, correo)`. */
  accountId: (email: string) => string;
  /** Operadora activa → su teléfono ("" sin teléfono); null si no. */
  resolve: (operatorId: string) => Promise<{ phone: string } | null>;
  /**
   * Usuario con `linkTo`: operatorId de la cuenta enlazada (la que marcó el
   * login con Google de ese correo), o null si aún no hay una activa.
   */
  linked?: (user: TestLoginUser) => Promise<string | null>;
};

/**
 * Correo + contraseña de un usuario de prueba → par de tokens, con el mismo
 * alcance que Entrar con Google: cuenta activa → `operator`; si no, prospecto
 * (mismo tope diario que el alta) → `signup`. Un correo desconocido corre el
 * mismo scrypt que uno conocido y responde igual (`invalid`). La cuenta es
 * propia del usuario de prueba (`passwordAccountId`): nunca la operadora fija
 * de BUSINESS_OPERATOR_EMAILS ni una cuenta de Google.
 */
export async function passwordLogin(
  deps: PasswordLoginDeps,
  input: { email: string; password: string; label?: string },
  now: Date,
): Promise<
  | { status: "ok"; pair: TokenPair }
  | { status: "invalid" }
  | { status: "limit" }
  /** `linkTo` sin cuenta enlazada activa todavía (D23). */
  | { status: "not_ready" }
> {
  const [first] = deps.users;
  if (!first) return { status: "invalid" };
  const email = normalizeTestEmail(input.email);
  const user = deps.users.find((u) => u.email === email);
  // Siempre un scrypt con los parámetros de un hash real.
  const matches = await verifyTestPassword(
    (user ?? first).hash,
    input.password,
  );
  if (!user || !matches) return { status: "invalid" };
  const label = input.label?.trim().slice(0, 60) || TEST_LOGIN_SESSION_LABEL;
  // Enlazado a la cuenta de otra persona: nunca se crea una cuenta propia.
  if (user.linkTo) {
    const target = (await deps.linked?.(user)) ?? null;
    const owner = target ? await deps.resolve(target) : null;
    if (!target || !owner) return { status: "not_ready" };
    const { tokens, hashes } = nextPair(now);
    await deps.sessions.open({
      operatorId: target,
      phone: owner.phone,
      scope: "operator",
      label,
      via: "password",
      ...hashes,
      now,
    });
    return { status: "ok", pair: view(tokens, "operator") };
  }
  const operatorId = deps.accountId(user.email);
  let found = await deps.resolve(operatorId);
  if (!found) {
    const account = await deps.accounts.get(operatorId);
    // Activa pero sin consultorio resoluble: no entra.
    if (account?.status === "activa") return { status: "invalid" };
    // Sin teléfono: el usuario de prueba es la identidad (como Google).
    if ((await deps.accounts.touch(operatorId, "", now)) === "limit")
      return { status: "limit" };
    // Un alta que se confirmó en paralelo ya es operadora.
    found = await deps.resolve(operatorId);
  }
  const scope: AppSessionScope = found ? "operator" : "signup";
  const { tokens, hashes } = nextPair(now);
  await deps.sessions.open({
    operatorId,
    phone: found?.phone ?? "",
    scope,
    label,
    via: "password",
    ...hashes,
    now,
  });
  return { status: "ok", pair: view(tokens, scope) };
}

// ── Renovar, salir y revocar ────────────────────────────────────────────────

export async function refreshAppSession(
  sessions: AppSessionStore,
  refreshToken: string,
  now: Date,
): Promise<{ status: "ok"; pair: TokenPair } | { status: "invalid" }> {
  if (!validAppToken(refreshToken)) return { status: "invalid" };
  const { tokens, hashes } = nextPair(now);
  const result = await sessions.rotate(
    appTokenDigest(refreshToken),
    hashes,
    now,
  );
  // `reused` ya revocó la familia: para el cliente es lo mismo que inválido.
  if (result.status !== "rotated") return { status: "invalid" };
  return { status: "ok", pair: view(tokens, result.session.scope) };
}

/** Cierra una sesión propia y borra los dispositivos de push que registró. */
export async function revokeAppSession(
  deps: { sessions: AppSessionStore; devices?: DeviceStore },
  sessionId: string,
  operatorId: string,
  now: Date,
): Promise<"revoked" | "none"> {
  const result = await deps.sessions.revoke(sessionId, operatorId, now);
  if (result === "revoked") await deps.devices?.removeForSession(sessionId);
  return result;
}
