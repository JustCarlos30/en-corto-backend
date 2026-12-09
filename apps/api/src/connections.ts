import { createSealedBoxCipher } from "@yacayo/adapter-cipher";
import { createGoogleCalendarOAuth } from "@yacayo/adapter-google";
import {
  type ConnectionStore,
  type TestMode,
  completeConnection,
  startConnection,
} from "@yacayo/application";
import type { readApiConfig } from "@yacayo/config";
import type { ApiDependencies } from "./http/types.js";

type Config = NonNullable<ReturnType<typeof readApiConfig>["connections"]>;

/**
 * Lado API de las conexiones OAuth (ADR 0015). Solo recibe la llave pública:
 * puede cifrar el refresh token, nunca descifrarlo.
 */
export function createApiConnections(
  config: Config,
  store: ConnectionStore,
  business: { businessId: string; origin: string },
  mode: TestMode,
  hasOperator: (id: string) => boolean,
): NonNullable<ApiDependencies["connections"]> {
  const google = createGoogleCalendarOAuth({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: `${business.origin}/oauth/callback`,
  });
  const providers = new Map([[google.provider, google]]);
  const cipher = createSealedBoxCipher({ publicKey: config.keys.publicKey });
  return {
    start: (token, operatorId, now) =>
      startConnection({ store, providers, token, operatorId, now }),
    complete: (state, binding, code, now) =>
      completeConnection({
        store,
        providers,
        cipher,
        businessId: business.businessId,
        mode,
        state,
        binding,
        code,
        hasOperator,
        now,
      }),
  };
}
