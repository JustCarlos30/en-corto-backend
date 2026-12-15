// Entrar a la web con Google (ADR 0020): OpenID Connect con PKCE, state y
// nonce. Solo entran identidades ya vinculadas: la confirmación de un vínculo
// nuevo era por WhatsApp y ya no existe (docs/deuda.md).
import { createHash, randomBytes } from "node:crypto";
import {
  type GoogleLoginProvider,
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
 * email_verified. Identifica por `sub`, nunca por el correo.
 */
export function googleIdentity(
  claims: Record<string, unknown>,
  expected: { audience: string; nonceHash: string; now: Date },
): { sub: string; email: string } | "unverified" | null {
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
  if (claims.email_verified !== true || !masked) return "unverified";
  return { sub, email: masked };
}

/**
 * API: abre el viaje a Google. El `state` y la cookie de vínculo atan el
 * regreso a este navegador; PKCE y `nonce`, al código.
 */
export async function startGoogleLogin(d: {
  store: WebLoginStore;
  provider: GoogleLoginProvider;
  now: Date;
}): Promise<{ url: string; binding: string }> {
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
   * Identidad vinculada y activa: abre la sesión web, atada a esa identidad
   * (`sub`).
   */
  | { kind: "session"; operatorId: string; identity: string }
  /** Esa cuenta de Google no está vinculada: no se crea nada pendiente. */
  | { kind: "unlinked" }
  /** Correo sin verificar en Google. */
  | { kind: "unverified" }
  /** Venció, ya se usó o volvió en otro navegador. */
  | { kind: "rejected" }
  /** Google no completó el canje o el id_token no es válido. */
  | { kind: "failed" };

/** API: regreso de Google (`/login/callback`). */
export async function completeGoogleLogin(d: {
  store: WebLoginStore;
  provider: GoogleLoginProvider;
  state: string;
  binding: string;
  code: string;
  /** Operadora fija o cuenta activa. */
  hasOperator: (operatorId: string) => boolean;
  now: Date;
}): Promise<GoogleLoginResult> {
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
  let claims: Record<string, unknown>;
  try {
    claims = await d.provider.exchange(d.code, pending.verifier);
  } catch {
    return { kind: "failed" };
  }
  const identity = googleIdentity(claims, {
    audience: d.provider.clientId,
    nonceHash: pending.nonceHash,
    now: d.now,
  });
  if (identity === "unverified") return { kind: "unverified" };
  if (!identity) return { kind: "failed" };
  const operatorId = await d.store.activeOperator(identity.sub);
  return operatorId && d.hasOperator(operatorId)
    ? { kind: "session", operatorId, identity: identity.sub }
    : { kind: "unlinked" };
}
