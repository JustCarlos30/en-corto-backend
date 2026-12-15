import { createGoogleLogin } from "@encorto/adapter-google";
import {
  type CompleteGoogleLoginDeps,
  completeGoogleLogin,
  startGoogleLogin,
  type WebLoginStore,
} from "@encorto/application";
import type { readApiConfig } from "@encorto/config";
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
  /** Fijas por correo y alta con Google (D19). */
  accounts: Pick<CompleteGoogleLoginDeps, "operatorForEmail" | "signup"> = {},
): NonNullable<ApiDependencies["webLogin"]> {
  const provider = createGoogleLogin({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: `${origin}/login/callback`,
  });
  return {
    start: (now, client) =>
      startGoogleLogin({
        store,
        provider,
        now,
        ...(client
          ? { client: client.client, clientChallenge: client.challenge }
          : {}),
      }),
    complete: (state, binding, code, now) =>
      completeGoogleLogin({
        store,
        provider,
        state,
        binding,
        code,
        hasOperator,
        ...accounts,
        now,
      }),
    owner: (sub) => store.activeOperator(sub),
  };
}

/**
 * Abre el almacén de Entrar con Google sin tumbar el arranque: si faltan
 * permisos en Atlas (createIndex Unauthorized), el login con Google queda
 * apagado y el resto de la API sigue arriba.
 */
export async function openOptionalWebLogin(
  open: () => Promise<WebLoginStore>,
  log: (message: string) => void = console.error,
): Promise<WebLoginStore | undefined> {
  try {
    return await open();
  } catch {
    log("Web login unavailable; Google login off");
    return undefined;
  }
}
