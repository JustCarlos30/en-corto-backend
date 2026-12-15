// Entrar a la web con Google (ADR 0020): OpenID Connect con PKCE, state y
// nonce, e identidades ligadas a la operadora solo con su Sí por WhatsApp.
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { WebLoginOperation } from "../operations/operation.js";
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

/**
 * Pie de la confirmación por WhatsApp. El worker la manda con dos botones
 * («Sí vincular», «No vincular»); si WhatsApp los rechaza, sale este texto.
 */
export const GOOGLE_LINK_ANSWER =
  "\n\nResponde *Sí vincular* o *No vincular* · vence en 10 min";
export const isGoogleLinkPrompt = (text: string) =>
  text.endsWith(GOOGLE_LINK_ANSWER);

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

/** Worker: responde «Vincular Google» con un enlace de un solo uso. */
export async function requestGoogleLink(d: {
  store: WebLoginStore;
  operatorId: string;
  origin: string;
  now: Date;
}): Promise<string> {
  const token = b64url(randomBytes(32));
  await d.store.issueLink(
    {
      tokenHash: sha256(token),
      operatorId: d.operatorId,
      expiresAt: new Date(d.now.getTime() + WEB_LINK_MS),
    },
    d.now,
  );
  const current = await d.store.active(d.operatorId);
  return `Para entrar a tu panel web con Google, abre este enlace y elige tu cuenta. Vence en 10 minutos y sirve una vez:\n${d.origin}/vincular#${token}\nDespués te pido aquí que confirmes con *Sí vincular*. No lo reenvíes.${
    current
      ? `\n\nYa tienes vinculada ${current.email}; si vinculas otra, la reemplaza.`
      : ""
  }`;
}

/**
 * API: abre el viaje a Google. Con `token` es la vinculación que llegó por
 * WhatsApp (se consume aquí); sin él, un login. El `state` y la cookie de
 * vínculo atan el regreso a este navegador; PKCE y `nonce`, al código.
 */
export async function startGoogleLogin(d: {
  store: WebLoginStore;
  provider: GoogleLoginProvider;
  token?: string;
  now: Date;
}): Promise<{ url: string; binding: string } | null> {
  if (d.token !== undefined && !isLinkSecret(d.token)) return null;
  const state = b64url(randomBytes(32));
  const nonce = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(32));
  const binding = b64url(randomBytes(32));
  const started = await d.store.startLogin(
    {
      ...(d.token !== undefined ? { tokenHash: sha256(d.token) } : {}),
      stateHash: sha256(state),
      bindingHash: sha256(binding),
      nonceHash: sha256(nonce),
      verifier,
      expiresAt: new Date(d.now.getTime() + WEB_LINK_MS),
    },
    d.now,
  );
  if (!started) return null;
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return {
    url: d.provider.authorizeUrl({ state, nonce, challenge }),
    binding,
  };
}

export type GoogleLoginResult =
  /**
   * Identidad vinculada y activa: abre la sesión web, atada a esa identidad
   * (`sub`) para que «Desvincular Google» la cierre.
   */
  | { kind: "session"; operatorId: string; identity: string }
  /**
   * Vinculación pendiente de su Sí por WhatsApp. `code` se muestra en su
   * pantalla y se repite en la confirmación: si no coincide, no es suya.
   */
  | { kind: "pending"; code: string }
  /** Esa cuenta de Google no está vinculada. */
  | { kind: "unlinked" }
  /** Esa cuenta de Google ya es de otra operadora. */
  | { kind: "taken" }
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
  if (!pending || (pending.operatorId && !d.hasOperator(pending.operatorId)))
    return { kind: "rejected" };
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
  if (pending.operatorId) {
    const code = String(randomInt(0, 10_000)).padStart(4, "0");
    const proposed = await d.store.propose(
      {
        operatorId: pending.operatorId,
        sub: identity.sub,
        email: identity.email,
        code,
        expiresAt: new Date(d.now.getTime() + WEB_LINK_MS),
      },
      d.now,
    );
    if (proposed === "taken") return { kind: "taken" };
    if (proposed === "pending") return { kind: "pending", code };
    return {
      kind: "session",
      operatorId: pending.operatorId,
      identity: identity.sub,
    };
  }
  const operatorId = await d.store.activeOperator(identity.sub);
  return operatorId && d.hasOperator(operatorId)
    ? { kind: "session", operatorId, identity: identity.sub }
    : { kind: "unlinked" };
}

/**
 * Worker: manda por WhatsApp la siguiente confirmación pendiente. Se reclama
 * una sola vez: si el envío falla no se reintenta (vuelve a pedir el enlace).
 * @deprecated Solo con `OPERATOR_WHATSAPP=full`: con `pointer` el «Sí
 * vincular» por WhatsApp ya no se atiende (docs/deuda.md).
 */
export async function sendNextGoogleLinkPrompt(d: {
  store: WebLoginStore;
  send: (operatorId: string, id: string, text: string) => Promise<void>;
  now: Date;
}): Promise<boolean> {
  const prompt = await d.store.claimPrompt(d.now);
  if (!prompt) return false;
  await d.send(
    prompt.operatorId,
    `google-${prompt.id}`,
    `¿Vinculo tu Google *${prompt.email}* a En Corto?${
      prompt.code
        ? ` Código: *${prompt.code}*. Debe ser el mismo que ves en tu pantalla.`
        : ""
    } Con esa cuenta entrarás a tu panel web. Si no la reconoces o el código no coincide, responde No: nadie entra sin tu Sí.${GOOGLE_LINK_ANSWER}`,
  );
  return true;
}

/** Worker: «Vincular Google», «Desvincular Google» y la respuesta Sí/No. */
export async function handleWebLogin(d: {
  store: WebLoginStore;
  operation: WebLoginOperation;
  operatorId: string;
  origin: string;
  now: Date;
}): Promise<string> {
  const panel = `${d.origin}/panel`;
  if (d.operation.kind === "googleLink") return requestGoogleLink(d);
  if (d.operation.kind === "googleUnlink") {
    const email = await d.store.unlink(d.operatorId, d.now);
    return email
      ? `Listo: desvinculé ${email}. Ya no podrás entrar a la web con esa cuenta, y si la tenías abierta con ella, se cerró.`
      : "No tienes una cuenta de Google vinculada. Para vincular una escribe Vincular Google.";
  }
  const result = await d.store.answer(
    d.operatorId,
    d.operation.accept,
    d.now,
    d.operation.prompt,
  );
  if (result === "stale")
    return "Por seguridad no vinculé nada: te llegó más de una confirmación de Google. Si fuiste tú, escribe Vincular Google otra vez y responde solo a la nueva.";
  if (result === "none")
    return "No hay ninguna vinculación pendiente o ya venció. Para vincular tu cuenta de Google escribe Vincular Google.";
  if (result === "taken")
    return "Esa cuenta de Google ya está vinculada a otra operadora. Escribe Vincular Google y usa otra cuenta.";
  return result.status === "active"
    ? `Listo: ${result.email} quedó vinculada. Entra a tu panel con *Entrar con Google* en ${panel}`
    : `No vinculé ${result.email}. Nadie entra a tu panel sin tu Sí.`;
}
