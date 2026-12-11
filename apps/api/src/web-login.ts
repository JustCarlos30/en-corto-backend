import { createGoogleLogin } from "@yacayo/adapter-google";
import {
  type WebLoginStore,
  completeGoogleLogin,
  startGoogleLogin,
} from "@yacayo/application";
import type { readApiConfig } from "@yacayo/config";
import type { ApiDependencies } from "./http/types.js";

type Config = NonNullable<ReturnType<typeof readApiConfig>["connections"]>;

/**
 * Entrar con Google (ADR 0020). Reutiliza el cliente OAuth de las conexiones
 * (mismo client_id y secreto) con el redirect {origin}/login/callback, que hay
 * que registrar en Google Cloud antes de desplegar.
 */
export function createApiWebLogin(
  config: Pick<Config, "clientId" | "clientSecret">,
  store: WebLoginStore,
  origin: string,
  hasOperator: (operatorId: string) => boolean,
): NonNullable<ApiDependencies["webLogin"]> {
  const provider = createGoogleLogin({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: `${origin}/login/callback`,
  });
  return {
    start: (token, now) =>
      startGoogleLogin({
        store,
        provider,
        ...(token !== undefined ? { token } : {}),
        now,
      }),
    complete: (state, binding, code, now) =>
      completeGoogleLogin({
        store,
        provider,
        state,
        binding,
        code,
        hasOperator,
        now,
      }),
  };
}
