// Flujo de conexión OAuth (ADR 0015): PKCE y token cifrado. Se conecta desde
// la app o el dashboard con bearer (D8, app-connections.ts).
import { createHash } from "node:crypto";
import {
  type ConnectionProvider,
  type ConnectionStore,
  type ConnectionSummary,
  providerLabel,
  type TokenCipher,
} from "../ports/connection-store.js";
import type { OAuthProvider } from "../ports/oauth-provider.js";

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

/** Dónde se guarda la conexión: el consultorio de quien la pidió (ADR 0017). */
export type ConnectionTenant = { store: ConnectionStore; businessId: string };

/**
 * `Conectar calendario` en el chat de la app: la autorización se da desde
 * Conexiones (D8). Ya no hay enlace /conectar (exigía la cookie del panel).
 */
export const CONNECT_FROM_SETTINGS = (provider: ConnectionProvider) =>
  `Para conectar ${providerLabel(provider)}, ve a Conexiones en Ajustes, en la app o en el dashboard, y toca Conectar. En Corto podrá leer tu agenda y solo agendará citas que apruebes.`;

/**
 * Canjea el código (PKCE), exige exactamente los scopes pedidos y guarda la
 * conexión con el refresh token cifrado en el consultorio `target`. Lo usan el
 * regreso de la app y el dashboard (`completeFromApp`).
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
