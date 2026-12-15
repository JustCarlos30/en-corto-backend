// Flujo de conexión OAuth (ADR 0015): enlace de un uso, PKCE y token cifrado.
import { createHash, randomBytes } from "node:crypto";
import {
  CONNECTION_LINK_MS,
  type ConnectionProvider,
  type ConnectionStore,
  type ConnectionSummary,
  providerLabel,
  type TokenCipher,
} from "../ports/connection-store.js";
import type { OAuthProvider } from "../ports/oauth-provider.js";

const b64url = (bytes: Buffer) => bytes.toString("base64url");
export const hashSecret = (raw: string) =>
  createHash("sha256").update(raw).digest("hex");
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
export const isLinkSecret = (value: unknown): value is string =>
  typeof value === "string" && secretPattern.test(value);

export const connectionAad = (
  businessId: string,
  mode: string,
  provider: ConnectionProvider,
) => JSON.stringify(["encorto.oauth.v1", businessId, mode, provider]);

/** Worker: responde `Conectar calendario` con un enlace de un solo uso. */
export async function requestConnection(d: {
  store: ConnectionStore;
  provider: ConnectionProvider;
  operatorId: string;
  origin: string;
  now: Date;
}): Promise<string> {
  const token = b64url(randomBytes(32));
  await d.store.issue(
    {
      tokenHash: hashSecret(token),
      operatorId: d.operatorId,
      provider: d.provider,
      expiresAt: new Date(d.now.getTime() + CONNECTION_LINK_MS),
    },
    d.now,
  );
  return `Para conectar ${providerLabel(d.provider)}, abre este enlace en el navegador donde ya entraste a tu panel con Google. En Corto podrá leer tu agenda y solo agendará citas que apruebes con Sí. Vence en 10 minutos y sirve una vez:\n${d.origin}/conectar#${token}\nNo lo reenvíes.`;
}

/** API: el navegador con sesión cambia el enlace por la URL del proveedor. */
export async function startConnection(d: {
  store: ConnectionStore;
  providers: ReadonlyMap<ConnectionProvider, OAuthProvider>;
  token: string;
  operatorId: string;
  now: Date;
}): Promise<{ url: string; binding: string } | null> {
  if (!isLinkSecret(d.token)) return null;
  const state = b64url(randomBytes(32));
  const binding = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(32));
  const started = await d.store.start(
    hashSecret(d.token),
    d.operatorId,
    {
      stateHash: hashSecret(state),
      bindingHash: hashSecret(binding),
      verifier,
    },
    d.now,
  );
  const provider = started && d.providers.get(started.provider);
  if (!provider) return null;
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { url: provider.authorizeUrl({ state, challenge }), binding };
}

/** Dónde se guarda la conexión: el consultorio de quien la pidió (ADR 0017). */
export type ConnectionTenant = { store: ConnectionStore; businessId: string };

/**
 * API: regreso del proveedor. Guarda la conexión con el token cifrado.
 * `store` guarda las solicitudes (plataforma); `tenant` decide en qué
 * consultorio queda la conexión. Sin `tenant`, va a `store` y `businessId`.
 */
export async function completeConnection(d: {
  store: ConnectionStore;
  providers: ReadonlyMap<ConnectionProvider, OAuthProvider>;
  cipher: TokenCipher;
  businessId: string;
  mode: string;
  state: string;
  binding: string;
  code: string;
  hasOperator: (id: string) => boolean;
  tenant?: (operatorId: string) => Promise<ConnectionTenant | null>;
  now: Date;
}): Promise<"connected" | "rejected" | "failed"> {
  if (
    !isLinkSecret(d.state) ||
    !isLinkSecret(d.binding) ||
    !/^[\x21-\x7e]{1,512}$/.test(d.code)
  )
    return "rejected";
  const pending = await d.store.complete(
    hashSecret(d.state),
    hashSecret(d.binding),
    d.now,
  );
  const provider = pending && d.providers.get(pending.provider);
  if (!pending || !provider || !d.hasOperator(pending.operatorId))
    return "rejected";
  const target = d.tenant
    ? await d.tenant(pending.operatorId)
    : { store: d.store, businessId: d.businessId };
  if (!target) return "rejected";
  return finishConnection({
    provider,
    target,
    cipher: d.cipher,
    mode: d.mode,
    operatorId: pending.operatorId,
    verifier: pending.verifier,
    code: d.code,
    now: d.now,
  });
}

/**
 * Canjea el código (PKCE), exige exactamente los scopes pedidos y guarda la
 * conexión con el refresh token cifrado en el consultorio `target`. Lo usan el
 * regreso con cookie (`completeConnection`) y el de la app (`completeFromApp`).
 */
export async function finishConnection(d: {
  provider: OAuthProvider;
  target: ConnectionTenant;
  cipher: TokenCipher;
  mode: string;
  operatorId: string;
  verifier: string;
  code: string;
  now: Date;
}): Promise<"connected" | "rejected" | "failed"> {
  const { provider, target } = d;
  let tokens: Awaited<ReturnType<OAuthProvider["exchange"]>>;
  try {
    tokens = await provider.exchange(d.code, d.verifier);
  } catch {
    return "failed";
  }
  // Solo se aceptan exactamente los scopes pedidos.
  const granted = new Set(tokens.scopes);
  if (
    granted.size !== provider.scopes.length ||
    !provider.scopes.every((s) => granted.has(s))
  ) {
    await provider.revoke(tokens.refreshToken).catch(() => false);
    return "rejected";
  }
  try {
    const account = await provider.account(tokens.accessToken);
    const refreshToken = await d.cipher.seal(
      tokens.refreshToken,
      connectionAad(target.businessId, d.mode, provider.provider),
    );
    await target.store.save({
      provider: provider.provider,
      account: account.slice(0, 254),
      scopes: [...provider.scopes],
      status: "active",
      connectedBy: d.operatorId,
      connectedAt: d.now.toISOString(),
      refreshToken,
    });
    return "connected";
  } catch {
    await provider.revoke(tokens.refreshToken).catch(() => false);
    return "failed";
  }
}

/** Worker: obtiene un access token de corta vida; nunca se persiste. */
export async function accessToken(d: {
  store: ConnectionStore;
  provider: OAuthProvider;
  cipher: TokenCipher;
  businessId: string;
  mode: string;
  now: () => Date;
}): Promise<string | null> {
  const connection = await d.store.get(d.provider.provider);
  // Con desconexión pedida desde el panel el token ya no se usa, aunque el
  // worker todavía no lo revoque.
  if (
    connection?.status !== "active" ||
    connection.closing ||
    !connection.refreshToken
  )
    return null;
  const aad = connectionAad(d.businessId, d.mode, d.provider.provider);
  const refreshToken = await d.cipher.open(connection.refreshToken, aad);
  const result = await d.provider.refresh(refreshToken);
  if (result === "invalid") {
    await d.store.close(d.provider.provider, "invalid", "provider", d.now());
    return null;
  }
  if (result.refreshToken && result.refreshToken !== refreshToken)
    await d.store.rotate(
      d.provider.provider,
      await d.cipher.seal(result.refreshToken, aad),
    );
  return result.accessToken;
}

/** Worker: `Desconectar calendario` revoca ante el proveedor y borra el token. */
export async function disconnect(d: {
  store: ConnectionStore;
  provider: OAuthProvider;
  cipher: TokenCipher;
  businessId: string;
  mode: string;
  operatorId: string;
  now: Date;
}): Promise<string> {
  const label = providerLabel(d.provider.provider);
  const connection = await d.store.get(d.provider.provider);
  if (connection?.status !== "active")
    return `${label}: no hay una conexión activa.`;
  let revoked = false;
  if (connection.refreshToken)
    try {
      revoked = await d.provider.revoke(
        await d.cipher.open(
          connection.refreshToken,
          connectionAad(d.businessId, d.mode, d.provider.provider),
        ),
      );
    } catch {
      revoked = false;
    }
  await d.store.close(d.provider.provider, "revoked", d.operatorId, d.now, {
    revokeConfirmed: revoked,
  });
  return revoked
    ? `${label} desconectado: revocamos el acceso y borramos el token.`
    : `${label} desconectado aquí y borramos el token, pero el proveedor no confirmó la revocación. Quita el acceso de En Corto desde la configuración de seguridad de tu cuenta.`;
}

export function describeConnections(list: ConnectionSummary[]): string {
  if (list.length === 0)
    return "Sin conexiones. Para agregar una: Conectar calendario";
  return list
    .map(
      (c) =>
        `${providerLabel(c.provider)}: ${c.status === "active" ? `activa (${c.account}; agenda solo con tu Sí)` : c.status === "invalid" ? "vencida; vuelve a escribir Conectar" : "desconectada"}`,
    )
    .join("\n");
}
