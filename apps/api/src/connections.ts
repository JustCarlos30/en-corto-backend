import { createSealedBoxCipher } from "@encorto/adapter-cipher";
import { createGoogleCalendarOAuth } from "@encorto/adapter-google";
import {
  type ConnectionCloseQueue,
  type ConnectionStore,
  type ConnectionTenant,
  type TestMode,
  completeConnection,
  connectFromSession,
  panelConnections,
  requestPanelDisconnect,
  startConnection,
} from "@encorto/application";
import type { readApiConfig } from "@encorto/config";
import type { ApiDependencies } from "./http/types.js";

type Config = NonNullable<ReturnType<typeof readApiConfig>["connections"]>;

/**
 * Lado API de las conexiones OAuth (ADR 0015 y 0018). Solo recibe la llave
 * pública: puede cifrar el refresh token, nunca descifrarlo.
 *
 * `requests` guarda las solicitudes en curso (plataforma); `tenant` dice en
 * qué consultorio queda la conexión de cada operadora (ADR 0017).
 */
const oauthProviders = (config: Config, origin: string) => {
  const google = createGoogleCalendarOAuth({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: `${origin}/oauth/callback`,
  });
  return new Map([[google.provider, google]]);
};

export function createApiConnections(
  config: Config,
  requests: ConnectionStore,
  business: { businessId: string; origin: string },
  mode: TestMode,
  hasOperator: (id: string) => boolean,
  tenant: (operatorId: string) => Promise<ConnectionTenant | null>,
): NonNullable<ApiDependencies["connections"]> {
  const providers = oauthProviders(config, business.origin);
  const cipher = createSealedBoxCipher({ publicKey: config.keys.publicKey });
  return {
    start: (token, operatorId, now) =>
      startConnection({ store: requests, providers, token, operatorId, now }),
    complete: (state, binding, code, now) =>
      completeConnection({
        store: requests,
        providers,
        cipher,
        businessId: business.businessId,
        mode,
        state,
        binding,
        code,
        hasOperator,
        tenant,
        now,
      }),
  };
}

/**
 * Pestaña Conexiones del panel. `store` es el consultorio de la sesión: el de
 * la plataforma para las operadoras fijas y el suyo para cada cuenta propia
 * (ADR 0020). Las solicitudes de un uso van a `requests` (plataforma), que es
 * donde las completa /oauth/callback; la conexión queda en su consultorio.
 */
export function createPanelConnections(
  config: Config,
  store: ConnectionStore & ConnectionCloseQueue,
  origin: string,
  requests: ConnectionStore = store,
): NonNullable<ApiDependencies["panelConnections"]> {
  const providers = oauthProviders(config, origin);
  return {
    list: async () => panelConnections(await store.list()),
    connect: (provider, operatorId, now) =>
      connectFromSession({
        store,
        requests,
        providers,
        provider,
        operatorId,
        now,
      }),
    disconnect: (provider, operatorId, now) =>
      requestPanelDisconnect({ queue: store, provider, operatorId, now }),
  };
}
