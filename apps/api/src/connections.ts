import { createSealedBoxCipher } from "@encorto/adapter-cipher";
import { createGoogleCalendarOAuth } from "@encorto/adapter-google";
import {
  type AppConnectReturn,
  type AppReturnResult,
  type ConnectionCloseQueue,
  type ConnectionProvider,
  type ConnectionReturnStore,
  type ConnectionStore,
  captureAppReturn,
  completeFromApp,
  connectFromApp,
  panelConnections,
  requestPanelDisconnect,
  type TestMode,
} from "@encorto/application";
import type { readApiConfig } from "@encorto/config";
import type { ApiDependencies, SessionConnections } from "./http/types.js";

type Config = NonNullable<ReturnType<typeof readApiConfig>["connections"]>;

/**
 * Lado API de las conexiones OAuth (ADR 0015 y 0018). Solo recibe la llave
 * pública: puede cifrar el refresh token, nunca descifrarlo.
 *
 * `requests` guarda las solicitudes en curso (plataforma); `tenant` dice en
 * qué consultorio queda la conexión de cada operadora (ADR 0017).
 */
const oauthProviders = (
  config: Config,
  origin: string,
  transport?: typeof fetch,
) => {
  const google = createGoogleCalendarOAuth({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: `${origin}/oauth/callback`,
    ...(transport ? { transport } : {}),
  });
  return new Map([[google.provider, google]]);
};

/**
 * Vuelta fija de cada llave (DECISIONS.md, D8): el cliente elige `web`, `app`
 * o `app-link`, nunca una URL. `state` y `ticket` solo van con `autorizado`.
 * En https van en el fragmento (no llegan a logs ni a Referer).
 */
const APP_RETURN_SCHEME = "encorto://conexion";
function appReturnLocation(
  origin: string,
  back: {
    returnTo: AppConnectReturn;
    provider: ConnectionProvider;
    result: AppReturnResult;
    state?: string;
    ticket?: string;
  },
): string {
  const params = new URLSearchParams({
    conexion: back.result,
    proveedor: back.provider,
    ...(back.result === "autorizado" && back.state && back.ticket
      ? { state: back.state, ticket: back.ticket }
      : {}),
  }).toString();
  if (back.returnTo === "app") return `${APP_RETURN_SCHEME}?${params}`;
  if (back.returnTo === "app-link") return `${origin}/app/conexion#${params}`;
  return `${origin}/app/#${params}`;
}

/** Regreso de Google (`/oauth/callback`) de las solicitudes con bearer (D8). */
export function createApiConnections(
  requests: ConnectionReturnStore,
  origin: string,
): NonNullable<ApiDependencies["connections"]> {
  return {
    capture: async (state, code, now) => {
      const back = await captureAppReturn({ requests, state, code, now });
      return back ? appReturnLocation(origin, back) : null;
    },
  };
}

/**
 * Conectar con bearer desde /v1 (D8). Las solicitudes viven en la plataforma
 * (`requests`, donde las ve /oauth/callback); la conexión queda en el
 * consultorio de la operadora, con la misma AAD que lee el worker.
 */
export function createAppConnections(d: {
  config: Config;
  requests: ConnectionStore & ConnectionReturnStore;
  origin: string;
  mode: TestMode;
  platformBusinessId: string;
  /** Conexiones de un consultorio (`requests` para la plataforma). */
  openOwn: (businessId: string) => Promise<ConnectionStore>;
  /** Solo pruebas: simulador de Google en lugar de la red. */
  transport?: typeof fetch;
}) {
  const providers = oauthProviders(d.config, d.origin, d.transport);
  const cipher = createSealedBoxCipher({ publicKey: d.config.keys.publicKey });
  const owns = new Map<string, Promise<ConnectionStore>>();
  const own = (businessId: string): Promise<ConnectionStore> => {
    if (businessId === d.platformBusinessId) return Promise.resolve(d.requests);
    let found = owns.get(businessId);
    if (!found) {
      found = d.openOwn(businessId);
      found.catch(() => owns.delete(businessId));
      owns.set(businessId, found);
    }
    return found;
  };
  type Caller = { operatorId: string; businessId: string; sessionId: string };
  return {
    start: async (
      caller: Caller,
      provider: ConnectionProvider,
      returnTo: AppConnectReturn,
      now: Date,
    ) =>
      connectFromApp({
        store: await own(caller.businessId),
        requests: d.requests,
        providers,
        provider,
        operatorId: caller.operatorId,
        sessionId: caller.sessionId,
        returnTo,
        now,
      }),
    complete: async (
      caller: Caller,
      provider: ConnectionProvider,
      proof: { state: unknown; ticket: unknown; binding: unknown },
      now: Date,
    ) =>
      completeFromApp({
        requests: d.requests,
        providers,
        cipher,
        target: {
          store: await own(caller.businessId),
          businessId: caller.businessId,
        },
        mode: d.mode,
        operatorId: caller.operatorId,
        sessionId: caller.sessionId,
        provider,
        ...proof,
        now,
      }),
  };
}

/**
 * Conexiones del consultorio de la sesión (/v1): listar y pedir la
 * desconexión. `store` es el de la plataforma para las operadoras fijas y el
 * suyo para cada cuenta propia (ADR 0020).
 */
export function createPanelConnections(
  store: ConnectionStore & ConnectionCloseQueue,
): SessionConnections {
  return {
    list: async () => panelConnections(await store.list()),
    disconnect: (provider, operatorId, now) =>
      requestPanelDisconnect({ queue: store, provider, operatorId, now }),
  };
}
