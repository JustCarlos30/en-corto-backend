// Conectar un calendario con bearer: app móvil (navegador del sistema) y
// dashboard web (popup o redirección), sin cookie de vínculo (DECISIONS.md, D8).
//
// 1. `connectFromApp`: solicitud de un uso (10 min) ligada a la operadora y a
//    su sesión de la app; devuelve la URL de Google y `binding` (solo su
//    digest se guarda).
// 2. `/oauth/callback` → `captureAppReturn`: no canjea el código. Lo sella con
//    una llave derivada de un `ticket` nuevo y redirige a la vuelta fija
//    (`returnTo`) con `state` + `ticket`. El ticket solo llega al navegador
//    que autorizó.
// 3. `completeFromApp`: la misma sesión manda `state`, `ticket` y `binding`;
//    se canjea con PKCE y se guarda la conexión cifrada.
//
// Si alguien manda su enlace a otra persona y esta autoriza, el ticket llega
// al navegador de la víctima y quien empezó no lo tiene; el `state` de la URL
// de Google no basta.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import {
  type AppConnectReturn,
  CONNECTION_LINK_MS,
  type ConnectionProvider,
  type ConnectionReturnStore,
  type ConnectionStore,
  type SealedCode,
  type TokenCipher,
} from "../ports/connection-store.js";
import type { OAuthProvider } from "../ports/oauth-provider.js";
import {
  type ConnectionTenant,
  finishConnection,
  hashSecret,
  isLinkSecret,
} from "./connections.js";

/** Desde que Google regresa, la app tiene esto para completar. */
export const APP_CONNECT_RETURN_MS = 5 * 60_000;

const b64url = (bytes: Buffer) => bytes.toString("base64url");
const validCode = (code: string) => /^[\x21-\x7e]{1,512}$/.test(code);

const codeKey = (ticket: string) =>
  Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(ticket, "utf8"),
      Buffer.alloc(0),
      "encorto.oauth.app-code.v1",
      32,
    ),
  );

/** AES-256-GCM con llave del ticket; AAD = digest del state. */
export function sealCode(
  code: string,
  ticket: string,
  stateHash: string,
): SealedCode {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", codeKey(ticket), iv);
  cipher.setAAD(Buffer.from(stateHash, "utf8"));
  const data = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
  return {
    iv: b64url(iv),
    data: b64url(data),
    tag: b64url(cipher.getAuthTag()),
  };
}

/** null si el ticket o el state no son los que sellaron el código. */
export function openCode(
  sealed: SealedCode,
  ticket: string,
  stateHash: string,
): string | null {
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      codeKey(ticket),
      Buffer.from(sealed.iv, "base64url"),
    );
    decipher.setAAD(Buffer.from(stateHash, "utf8"));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(sealed.data, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * API, `POST /v1/connections/{provider}/connect` con bearer. `store` es el
 * consultorio de la operadora (para no reemplazar una conexión vigente);
 * `requests`, las solicitudes de la plataforma (donde las ve /oauth/callback).
 */
export async function connectFromApp(d: {
  store: ConnectionStore;
  requests: ConnectionStore;
  providers: ReadonlyMap<ConnectionProvider, OAuthProvider>;
  provider: ConnectionProvider;
  operatorId: string;
  sessionId: string;
  returnTo: AppConnectReturn;
  now: Date;
}): Promise<
  { url: string; binding: string; expiresAt: string } | "connected" | null
> {
  const oauth = d.providers.get(d.provider);
  if (!oauth || !d.sessionId) return null;
  if ((await d.store.get(d.provider))?.status === "active") return "connected";
  const token = b64url(randomBytes(32));
  const expiresAt = new Date(d.now.getTime() + CONNECTION_LINK_MS);
  await d.requests.issue(
    {
      tokenHash: hashSecret(token),
      operatorId: d.operatorId,
      provider: d.provider,
      expiresAt,
    },
    d.now,
  );
  const state = b64url(randomBytes(32));
  const binding = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(32));
  const started = await d.requests.start(
    hashSecret(token),
    d.operatorId,
    {
      stateHash: hashSecret(state),
      bindingHash: hashSecret(binding),
      verifier,
      sessionId: d.sessionId,
      returnTo: d.returnTo,
    },
    d.now,
  );
  if (!started) return null;
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return {
    url: oauth.authorizeUrl({ state, challenge }),
    binding,
    expiresAt: expiresAt.toISOString(),
  };
}

export type AppReturnResult = "autorizado" | "cancelado" | "vencido";

/**
 * API, `/oauth/callback` sin cookie. `code` null = Google regresó con error
 * (la operadora canceló). null = el `state` no es de una solicitud con bearer
 * (sigue el flujo de cookie de siempre).
 */
export async function captureAppReturn(d: {
  requests: ConnectionReturnStore;
  state: string;
  code: string | null;
  now: Date;
}): Promise<{
  provider: ConnectionProvider;
  returnTo: AppConnectReturn;
  result: AppReturnResult;
  /** Solo con `autorizado`: lo que la app manda a /complete. */
  state?: string;
  ticket?: string;
} | null> {
  if (!isLinkSecret(d.state)) return null;
  const stateHash = hashSecret(d.state);
  if (d.code === null || !validCode(d.code)) {
    const back = await d.requests.capture(stateHash, "denied", d.now);
    if (!back) return null;
    return {
      provider: back.provider,
      returnTo: back.returnTo,
      result: back.result === "expired" ? "vencido" : "cancelado",
    };
  }
  const ticket = b64url(randomBytes(32));
  const back = await d.requests.capture(
    stateHash,
    {
      ticketHash: hashSecret(ticket),
      code: sealCode(d.code, ticket, stateHash),
      expiresAt: new Date(d.now.getTime() + APP_CONNECT_RETURN_MS),
    },
    d.now,
  );
  if (!back) return null;
  if (back.result !== "captured")
    return {
      provider: back.provider,
      returnTo: back.returnTo,
      result: back.result === "expired" ? "vencido" : "cancelado",
    };
  return {
    provider: back.provider,
    returnTo: back.returnTo,
    result: "autorizado",
    state: d.state,
    ticket,
  };
}

/**
 * API, `POST /v1/connections/{provider}/complete`. Exige la misma operadora,
 * la misma sesión, `binding` y `ticket` correctos, y una solicitud vigente sin
 * usar. `connected` = ya había una conexión vigente (no se reemplaza).
 */
export async function completeFromApp(d: {
  requests: ConnectionReturnStore;
  providers: ReadonlyMap<ConnectionProvider, OAuthProvider>;
  cipher: TokenCipher;
  /** Consultorio de la operadora (ADR 0017): ahí queda la conexión. */
  target: ConnectionTenant;
  mode: string;
  operatorId: string;
  sessionId: string;
  provider: ConnectionProvider;
  state: unknown;
  ticket: unknown;
  binding: unknown;
  now: Date;
}): Promise<"connected" | "already" | "rejected" | "failed"> {
  const oauth = d.providers.get(d.provider);
  if (
    !oauth ||
    !d.sessionId ||
    !isLinkSecret(d.state) ||
    !isLinkSecret(d.ticket) ||
    !isLinkSecret(d.binding)
  )
    return "rejected";
  const stateHash = hashSecret(d.state);
  const redeemed = await d.requests.redeem(
    {
      stateHash,
      ticketHash: hashSecret(d.ticket),
      bindingHash: hashSecret(d.binding),
      operatorId: d.operatorId,
      sessionId: d.sessionId,
      provider: d.provider,
    },
    d.now,
  );
  if (!redeemed) return "rejected";
  const code = openCode(redeemed.code, d.ticket, stateHash);
  if (!code) return "rejected";
  // Una conexión vigente no se reemplaza (ni se pisa su token sin revocar).
  if ((await d.target.store.get(d.provider))?.status === "active")
    return "already";
  return finishConnection({
    provider: oauth,
    target: d.target,
    cipher: d.cipher,
    mode: d.mode,
    operatorId: d.operatorId,
    verifier: redeemed.verifier,
    code,
    now: d.now,
  });
}
