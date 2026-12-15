// Entrar con Google (ADR 0020 y docs/api/DECISIONS.md D19): OpenID Connect con
// PKCE, state y nonce. El callback no abre la sesión de la app: deja un código
// de canje de un solo uso (60 s) que `POST /v1/auth/google/exchange` cambia por
// tokens v1. Quién es la cuenta de Google:
// - identidad ya vinculada (`web_identities`) → esa operadora;
// - correo verificado en BUSINESS_OPERATOR_EMAILS → operadora fija (se vincula);
// - si no, con alta abierta → cuenta propia por `sub` (prospecto, sesión `signup`).
import { createHash, randomBytes } from "node:crypto";
import type { AccountStore } from "../ports/account-store.js";
import {
  GOOGLE_EXCHANGE_MS,
  type GoogleLoginClient,
  type GoogleLoginProvider,
  type GoogleLoginScope,
  WEB_LINK_MS,
  type WebLoginStore,
} from "../ports/web-login.js";
import { isLinkSecret } from "./connections.js";

const b64url = (bytes: Buffer) => bytes.toString("base64url");
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/** Emisores válidos del id_token de Google (OpenID Connect Discovery). */
export const GOOGLE_ISSUERS = [
  "https://accounts.google.com",
  "accounts.google.com",
] as const;
/** Tolerancia de reloj para `iat`. */
const CLOCK_SKEW_S = 300;

/** Reto S256 del cliente: BASE64URL(SHA-256(verificador)), 43 caracteres. */
export const validClientChallenge = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

/** Verificador PKCE (RFC 7636): 43 a 128 caracteres sin reservar. */
export const validClientVerifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(value);

/** Reto S256 de un verificador. */
export const clientChallengeOf = (verifier: string) =>
  b64url(createHash("sha256").update(verifier, "ascii").digest());

/** Código de canje: 32 bytes en base64url (43 caracteres). */
export const validExchangeCode = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

/** Digest con el que se guarda el código de canje. */
export const exchangeCodeDigest = (code: string) => sha256(code);

/**
 * operatorId de una operadora fija que entra con Google
 * (BUSINESS_OPERATOR_EMAILS). Opaco y estable por consultorio y correo.
 */
export const googleOperatorId = (businessId: string, email: string) =>
  sha256(
    JSON.stringify([
      "encorto.google.operator.v1",
      businessId,
      email.trim().toLowerCase(),
    ]),
  );

/** operatorId de la cuenta propia (alta) de una cuenta de Google (`sub`). */
export const googleAccountId = (businessId: string, sub: string) =>
  sha256(JSON.stringify(["encorto.google.account.v1", businessId, sub]));

/** «ana.lopez@gmail.com» → «a***@gmail.com». null si no parece correo. */
export function maskEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  const local = email.slice(0, at);
  const domain = email.slice(at + 1).toLowerCase();
  if (
    at < 1 ||
    email.length > 254 ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ||
    /\s/.test(local)
  )
    return null;
  return `${[...local][0] ?? ""}***@${domain}`;
}

/**
 * Valida los claims del id_token que llegó directo del token endpoint de
 * Google por TLS y autenticado con el client secret. Por eso, como permite
 * OIDC Core 3.1.3.7, la firma no se verifica; sí iss, aud, exp, nonce y
 * email_verified. Identifica por `sub`, nunca por el correo. `verifiedEmail`
 * (minúsculas) solo se compara contra BUSINESS_OPERATOR_EMAILS y
 * PLATFORM_CLABE_OWNER_EMAILS: no se guarda ni se escribe en el log.
 */
export function googleIdentity(
  claims: Record<string, unknown>,
  expected: { audience: string; nonceHash: string; now: Date },
): { sub: string; email: string; verifiedEmail: string } | "unverified" | null {
  const now = Math.floor(expected.now.getTime() / 1000);
  const { iss, aud, azp, exp, iat, nonce, sub, email } = claims;
  const audience = Array.isArray(aud)
    ? aud.includes(expected.audience) && azp === expected.audience
    : aud === expected.audience;
  if (
    !(GOOGLE_ISSUERS as readonly unknown[]).includes(iss) ||
    !audience ||
    typeof exp !== "number" ||
    exp <= now ||
    (iat !== undefined &&
      (typeof iat !== "number" || iat > now + CLOCK_SKEW_S)) ||
    typeof nonce !== "string" ||
    sha256(nonce) !== expected.nonceHash ||
    typeof sub !== "string" ||
    !/^[A-Za-z0-9_-]{1,255}$/.test(sub)
  )
    return null;
  const masked = typeof email === "string" ? maskEmail(email) : null;
  if (claims.email_verified !== true || !masked || typeof email !== "string")
    return "unverified";
  return { sub, email: masked, verifiedEmail: email.trim().toLowerCase() };
}

/**
 * API: abre el viaje a Google. El `state` y la cookie de vínculo atan el
 * regreso a este navegador; PKCE y `nonce`, al código. La app manda además su
 * propio reto (`clientChallenge`) para que solo ella pueda canjear el código.
 */
export async function startGoogleLogin(d: {
  store: WebLoginStore;
  provider: GoogleLoginProvider;
  now: Date;
  client?: GoogleLoginClient;
  clientChallenge?: string;
}): Promise<{ url: string; binding: string }> {
  if (
    d.clientChallenge !== undefined &&
    !validClientChallenge(d.clientChallenge)
  )
    throw new Error("Invalid client challenge");
  const state = b64url(randomBytes(32));
  const nonce = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(32));
  const binding = b64url(randomBytes(32));
  await d.store.startLogin(
    {
      stateHash: sha256(state),
      bindingHash: sha256(binding),
      nonceHash: sha256(nonce),
      verifier,
      expiresAt: new Date(d.now.getTime() + WEB_LINK_MS),
      ...(d.client === "app" ? { client: "app" as const } : {}),
      ...(d.clientChallenge ? { clientChallenge: d.clientChallenge } : {}),
    },
    d.now,
  );
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return {
    url: d.provider.authorizeUrl({ state, nonce, challenge }),
    binding,
  };
}

export type GoogleLoginResult =
  /**
   * Cuenta reconocida: el código de canje de un solo uso (en claro, solo
   * para el redirect) abre una sesión v1 `operator` o `signup`.
   */
  | {
      kind: "session";
      operatorId: string;
      identity: string;
      scope: GoogleLoginScope;
      client: GoogleLoginClient;
      code: string;
    }
  /** Esa cuenta de Google no tiene operadora y no hay alta abierta. */
  | { kind: "unlinked"; client?: GoogleLoginClient }
  /** Correo sin verificar en Google. */
  | { kind: "unverified"; client?: GoogleLoginClient }
  /** Venció, ya se usó o volvió en otro navegador. */
  | { kind: "rejected"; client?: GoogleLoginClient }
  /** Google no completó el canje o el id_token no es válido. */
  | { kind: "failed"; client?: GoogleLoginClient }
  /** Prospecto que pasó el tope diario del alta (ADR 0017). */
  | { kind: "limit"; client?: GoogleLoginClient };

export type CompleteGoogleLoginDeps = {
  store: WebLoginStore;
  provider: GoogleLoginProvider;
  state: string;
  binding: string;
  code: string;
  /** Operadora fija o cuenta activa. */
  hasOperator: (operatorId: string) => boolean;
  /** Correo verificado (minúsculas) → operadora fija; BUSINESS_OPERATOR_EMAILS. */
  operatorForEmail?: (email: string) => string | undefined;
  /** Alta abierta (BUSINESS_SIGNUP=on). */
  signup?: {
    accounts: AccountStore;
    /** `googleAccountId(BUSINESS_ID, sub)`. */
    accountId: (sub: string) => string;
    /**
     * Correo verificado (minúsculas) en PLATFORM_CLABE_OWNER_EMAILS (D22).
     * En cada login de su cuenta propia se guarda solo el indicador
     * `platformClabeOwner`, nunca el correo.
     */
    platformClabeOwner?: (email: string) => boolean;
    /**
     * Correo verificado (minúsculas) → digests de los usuarios de prueba con
     * ese `linkTo` (D23); [] si ninguno. En cada login de su cuenta propia
     * se guardan (o se quitan) en la cuenta; nunca el correo.
     */
    testLoginLinks?: (email: string) => readonly string[];
  };
  now: Date;
};

/** Quién es la cuenta de Google: alcance de la sesión o por qué no entra. */
async function resolveGoogleAccount(
  d: CompleteGoogleLoginDeps,
  identity: { sub: string; email: string; verifiedEmail: string },
): Promise<
  | { kind: "ok"; operatorId: string; scope: GoogleLoginScope }
  | { kind: "unlinked" | "limit" }
> {
  const ownAccount = d.signup?.accountId(identity.sub);
  /** Cuenta propia de este `sub`: activa → operator; si no, alta (con tope). */
  const own = async (operatorId: string) => {
    const signup = d.signup;
    if (!signup) return { kind: "unlinked" as const };
    const account = await signup.accounts.get(operatorId);
    if (account?.status === "activa")
      return { kind: "ok" as const, operatorId, scope: "operator" as const };
    // Mismo tope que el alta por teléfono: cuenta como un mensaje del prospecto.
    // Sin teléfono: la cuenta de Google es la identidad.
    const gate = await signup.accounts.touch(operatorId, "", d.now);
    return gate === "limit"
      ? { kind: "limit" as const }
      : { kind: "ok" as const, operatorId, scope: "signup" as const };
  };
  const linked = await d.store.activeOperator(identity.sub);
  if (linked) {
    if (d.hasOperator(linked))
      return { kind: "ok", operatorId: linked, scope: "operator" };
    // Solo la cuenta propia de este `sub` vuelve al alta; una fija retirada no.
    return linked === ownAccount ? own(linked) : { kind: "unlinked" };
  }
  const fixed = d.operatorForEmail?.(identity.verifiedEmail);
  const target = fixed && d.hasOperator(fixed) ? fixed : ownAccount;
  if (!target) return { kind: "unlinked" };
  const linkedNow = await d.store.link(
    { sub: identity.sub, email: identity.email, operatorId: target },
    d.now,
  );
  // Otra identidad ya ocupa esa operadora (o esta cuenta se vinculó en
  // paralelo a otra): no se reasigna nada.
  if (linkedNow === "taken") {
    const again = await d.store.activeOperator(identity.sub);
    if (again !== target) return { kind: "unlinked" };
  }
  return target === fixed
    ? { kind: "ok", operatorId: target, scope: "operator" }
    : own(target);
}

/** API: regreso de Google (`/login/callback`). */
export async function completeGoogleLogin(
  d: CompleteGoogleLoginDeps,
): Promise<GoogleLoginResult> {
  if (
    !isLinkSecret(d.state) ||
    !isLinkSecret(d.binding) ||
    !/^[\x21-\x7e]{1,512}$/.test(d.code)
  )
    return { kind: "rejected" };
  const pending = await d.store.completeLogin(
    sha256(d.state),
    sha256(d.binding),
    d.now,
  );
  if (!pending) return { kind: "rejected" };
  const client = pending.client;
  let claims: Record<string, unknown>;
  try {
    claims = await d.provider.exchange(d.code, pending.verifier);
  } catch {
    return { kind: "failed", client };
  }
  const identity = googleIdentity(claims, {
    audience: d.provider.clientId,
    nonceHash: pending.nonceHash,
    now: d.now,
  });
  if (identity === "unverified") return { kind: "unverified", client };
  if (!identity) return { kind: "failed", client };
  const who = await resolveGoogleAccount(d, identity);
  if (who.kind !== "ok") return { kind: who.kind, client };
  // Dueña de la CLABE reservada (D22): se recalcula en cada login de su
  // cuenta propia, así quitar el correo de la variable la retira.
  if (d.signup && who.operatorId === d.signup.accountId(identity.sub))
    await d.signup.accounts.setPlatformClabeOwner(
      who.operatorId,
      d.signup.platformClabeOwner?.(identity.verifiedEmail) === true,
    );
  // Usuarios de prueba enlazados a esta cuenta (D23), con la misma regla.
  if (
    d.signup?.testLoginLinks &&
    who.operatorId === d.signup.accountId(identity.sub)
  )
    await d.signup.accounts.setTestLoginLinks?.(
      who.operatorId,
      d.signup.testLoginLinks(identity.verifiedEmail),
    );
  const code = b64url(randomBytes(32));
  await d.store.issueExchange(
    {
      codeHash: exchangeCodeDigest(code),
      operatorId: who.operatorId,
      identity: identity.sub,
      scope: who.scope,
      ...(pending.clientChallenge
        ? { clientChallenge: pending.clientChallenge }
        : {}),
      expiresAt: new Date(d.now.getTime() + GOOGLE_EXCHANGE_MS),
    },
    d.now,
  );
  return {
    kind: "session",
    operatorId: who.operatorId,
    identity: identity.sub,
    scope: who.scope,
    client,
    code,
  };
}
