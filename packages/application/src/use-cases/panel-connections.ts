// Panel web: conexiones (MCP) y memoria del negocio (ADR 0018, sección Panel).
import { randomBytes } from "node:crypto";
import type { AssistantStore } from "../ports/assistant-store.js";
import {
  CONNECTION_LINK_MS,
  type ConnectionCloseQueue,
  type ConnectionProvider,
  type ConnectionStore,
  type ConnectionSummary,
  type TokenCipher,
} from "../ports/connection-store.js";
import type { OAuthProvider } from "../ports/oauth-provider.js";
import { disconnect, hashSecret, startConnection } from "./connections.js";

/** Proveedores que el panel ofrece conectar, con su nombre visible. */
export const PANEL_PROVIDERS: Readonly<Record<ConnectionProvider, string>> = {
  "google-calendar": "Google Calendar",
};

export type PanelConnectionState =
  | "active"
  | "closing"
  | "invalid"
  | "disconnected";

export type PanelConnection = {
  provider: ConnectionProvider;
  name: string;
  state: PanelConnectionState;
  /** Cuenta conectada; solo si la conexión sigue vigente o vencida. */
  account?: string;
  connectedAt?: string;
  /**
   * Desconectada aquí, pero Google no confirmó que quitó el acceso: la
   * operadora debe quitarlo desde su cuenta.
   */
  revokeUnconfirmed?: boolean;
};

export const isPanelProvider = (value: unknown): value is ConnectionProvider =>
  typeof value === "string" && Object.hasOwn(PANEL_PROVIDERS, value);

/** Una fila por proveedor ofrecido, aunque nunca se haya conectado. */
export function panelConnections(list: ConnectionSummary[]): PanelConnection[] {
  return (Object.keys(PANEL_PROVIDERS) as ConnectionProvider[]).map(
    (provider) => {
      const c = list.find((x) => x.provider === provider);
      const name = PANEL_PROVIDERS[provider];
      if (!c) return { provider, name, state: "disconnected" };
      if (c.status === "revoked")
        return c.revokeUnconfirmed
          ? {
              provider,
              name,
              state: "disconnected",
              account: c.account,
              revokeUnconfirmed: true,
            }
          : { provider, name, state: "disconnected" };
      return {
        provider,
        name,
        state:
          c.status === "invalid" ? "invalid" : c.closing ? "closing" : "active",
        account: c.account,
        connectedAt: c.connectedAt,
      };
    },
  );
}

/**
 * API: la sesión web ya prueba quién es la operadora, así que el panel no
 * necesita el enlace de WhatsApp. Emite la solicitud de un uso del lado del
 * servidor (el secreto nunca sale de esta función) y la arranca enseguida:
 * se conservan `state`, PKCE y la cookie de vínculo del flujo normal.
 */
export async function connectFromSession(d: {
  /** Conexiones del consultorio de la operadora (ADR 0017). */
  store: ConnectionStore;
  /**
   * Dónde viven las solicitudes de un uso: las de la plataforma, que es donde
   * las completa `/oauth/callback`. Sin esto, en `store`.
   */
  requests?: ConnectionStore;
  providers: ReadonlyMap<ConnectionProvider, OAuthProvider>;
  provider: ConnectionProvider;
  operatorId: string;
  now: Date;
}): Promise<{ url: string; binding: string } | "connected" | null> {
  if (!d.providers.has(d.provider)) return null;
  // Una conexión vigente no se reemplaza: primero se desconecta (y se revoca).
  if ((await d.store.get(d.provider))?.status === "active") return "connected";
  const requests = d.requests ?? d.store;
  const token = randomBytes(32).toString("base64url");
  await requests.issue(
    {
      tokenHash: hashSecret(token),
      operatorId: d.operatorId,
      provider: d.provider,
      expiresAt: new Date(d.now.getTime() + CONNECTION_LINK_MS),
    },
    d.now,
  );
  return startConnection({
    store: requests,
    providers: d.providers,
    token,
    operatorId: d.operatorId,
    now: d.now,
  });
}

/** API: pide la desconexión; el worker revoca ante el proveedor. */
export async function requestPanelDisconnect(d: {
  queue: ConnectionCloseQueue;
  provider: ConnectionProvider;
  operatorId: string;
  now: Date;
}): Promise<"closing" | "none"> {
  return (await d.queue.requestClose(d.provider, d.operatorId, d.now))
    ? "closing"
    : "none";
}

/**
 * Worker: atiende las desconexiones pedidas desde el panel con el mismo caso
 * de uso que `Desconectar calendario`: revoca, borra el token y deja auditoría
 * de quién lo pidió. Devuelve cuántas cerró.
 */
export async function processPanelDisconnects(d: {
  queue: ConnectionCloseQueue;
  store: ConnectionStore;
  provider: OAuthProvider;
  cipher: TokenCipher;
  businessId: string;
  mode: string;
  now: () => Date;
}): Promise<number> {
  let closed = 0;
  for (const request of await d.queue.pendingClose()) {
    if (request.provider !== d.provider.provider) continue;
    await disconnect({ ...d, operatorId: request.by, now: d.now() });
    closed++;
  }
  return closed;
}

// ---------- Memoria del negocio

export type PanelMemoryStore = Pick<AssistantStore, "recall" | "forget">;
export type PanelFact = {
  id: string;
  subject: string;
  fact: string;
  approvedAt: string;
};

const factId = /^[0-9a-f]{16}$/;

/** Hechos activos, los más recientes primero. */
export async function listPanelMemory(
  store: PanelMemoryStore,
): Promise<PanelFact[]> {
  return (await store.recall()).map((f) => ({
    id: f.id,
    subject: f.subject,
    fact: f.fact,
    approvedAt: f.approvedAt,
  }));
}

/** Igual que `Olvida ID`: borra el contenido y deja quién y cuándo. */
export async function forgetPanelFact(
  store: PanelMemoryStore,
  id: unknown,
  operatorId: string,
  now: Date,
): Promise<"forgotten" | "missing" | "invalid"> {
  if (typeof id !== "string" || !factId.test(id)) return "invalid";
  return (await store.forget(id, operatorId, now)) ? "forgotten" : "missing";
}
