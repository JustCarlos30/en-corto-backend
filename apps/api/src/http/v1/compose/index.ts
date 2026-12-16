// Composición completa de /v1 (API_V1=on). main.ts solo llama a `composeV1`
// con Mongo y la configuración ya leída, y arranca el sondeador de eventos con
// la señal de apagado. Cada área tiene su composición en este directorio.
import {
  type connectTemplateStore,
  storeFailure,
} from "@encorto/adapter-mongo";
import type {
  Account,
  AccountStore,
  ConnectionReturnStore,
  ConnectionStore,
  TestMode,
  WebLoginStore,
} from "@encorto/application";
import type { readApiConfig, readApiV1Config } from "@encorto/config";
import type { V1Dependencies } from "../types.js";
import { composeV1Auth } from "./auth.js";
import { composeChat } from "./chat.js";
import { createEventsComposition } from "./events.js";
import { composePlansCharges } from "./plans.js";
import { composeV1Resources } from "./resources.js";

type Mongo = Awaited<ReturnType<typeof connectTemplateStore>>;
type ApiConfig = ReturnType<typeof readApiConfig>;
type Business = NonNullable<ApiConfig["business"]>;

export type V1Composition = {
  deps: V1Dependencies;
  /** Arranca el sondeador del outbox; se detiene con la señal de apagado. */
  start(signal: AbortSignal): void;
};

/** Un store de /v1 que no abrió: cuál y sobre qué colecciones. */
export class V1StoreError extends Error {
  constructor(
    readonly store: string,
    readonly collections: readonly string[],
    readonly reason: unknown,
  ) {
    super(`No se pudo abrir ${store}`);
  }
}

/** Abre un store de /v1; si falla, el error dice cuál y sus colecciones. */
function opening<T>(
  store: string,
  collections: readonly string[],
  open: () => Promise<T>,
): Promise<T> {
  return open().catch((error: unknown) => {
    throw new V1StoreError(store, collections, error);
  });
}

/** Línea de log de un arranque de /v1 fallido: qué store, qué colección y qué hacer. */
export function v1StartupFailure(error: unknown): string {
  const where =
    error instanceof V1StoreError
      ? `${error.store} (colecciones ${error.collections.join(", ")})`
      : "la composición";
  const reason = storeFailure(
    error instanceof V1StoreError ? error.reason : error,
  );
  return `API v1 no disponible: no se pudo abrir ${where}: ${reason}. Revisa que el usuario de Mongo del api pueda leer, escribir y crear índices en esas colecciones. /v1 responde 503; los webhooks de pey y Kapso y los cobros siguen funcionando.`;
}

/**
 * `composeV1` sin tumbar el api: si un store de /v1 no abre (p. ej. el rol de
 * Atlas aún no tiene sus colecciones), deja una línea de error clara y
 * devuelve "unavailable" para que /v1 responda 503 y lo demás siga.
 */
export async function composeV1OrUnavailable(
  input: Parameters<typeof composeV1>[0],
  log: (line: string) => void = (line) => console.error(line),
): Promise<V1Composition | "unavailable"> {
  try {
    return await composeV1(input);
  } catch (error) {
    log(v1StartupFailure(error));
    return "unavailable";
  }
}

export async function composeV1(input: {
  mongo: Mongo;
  mode: TestMode;
  business: Business;
  config: NonNullable<ReturnType<typeof readApiV1Config>>;
  /** Cuentas (BUSINESS_SIGNUP=on). */
  accounts?: AccountStore;
  /** `registry.add`: una cuenta recién activada opera sin esperar al refresco. */
  onActivated?: (account: Account) => void;
  /** Entrar con Google: canje del código del callback (D19). */
  googleLogin?: Pick<WebLoginStore, "takeExchange">;
  /** Conexiones OAuth (config y solicitudes de la plataforma). */
  connections?: {
    config: NonNullable<ApiConfig["connections"]>;
    requests: ConnectionStore & ConnectionReturnStore;
  };
  /** TRUST_PROXY_HOPS (IP del cliente para los topes). */
  trustProxyHops: number;
  /**
   * Con el flujo de cita recibiendo mensajes de pacientes (cobros
   * configurados): ventana de 24 h para los pasos `Mensaje`.
   */
  patientMessages?: boolean;
}): Promise<V1Composition> {
  const { mongo, business, config } = input;
  // D22: solo el hash viaja a /v1; los correos solo los usa el login.
  const platformClabe = business.platformClabe
    ? { sha256: business.platformClabe.sha256 }
    : undefined;
  const outbox = await opening(
    "el outbox de eventos",
    ["app_events", "app_counters"],
    () => mongo.openEventOutbox(),
  );
  const events = createEventsComposition({
    outbox,
    pollMs: config.eventsPollMs,
  });
  const auth = await opening(
    "las sesiones y códigos de la app",
    ["app_sessions", "app_otp", "app_devices", "app_rate_limits"],
    () =>
      composeV1Auth({
        mongo,
        mode: input.mode,
        business,
        config,
        ...(input.accounts ? { accounts: input.accounts } : {}),
        ...(input.onActivated ? { onActivated: input.onActivated } : {}),
        ...(platformClabe ? { platformClabe } : {}),
        ...(input.googleLogin ? { googleLogin: input.googleLogin } : {}),
        log: (line) => console.info(line),
      }),
  );
  const profiles = business.signup
    ? await opening("los perfiles de cuentas", ["accounts"], () =>
        mongo.openAccountProfiles(),
      )
    : undefined;
  const chat = await opening(
    "el chat de la app",
    ["chat_messages", "operator_chat_commands", "assistant_plans"],
    () => composeChat({ mongo, events: outbox }),
  );
  const resources = composeV1Resources({
    platformBusinessId: business.businessId,
    platform: mongo,
    forBusiness: (id) => mongo.forBusiness(id),
    origin: business.origin,
    mode: input.mode,
    ...(profiles ? { accounts: profiles } : {}),
    ...(platformClabe ? { platformClabe } : {}),
    clientChannel: config.clientChannel,
    ...(config.requireOwnAccount ? { requireOwnAccount: true } : {}),
    ...(config.demoBudget ? { demo: config.demoBudget } : {}),
    ...(input.connections ? { connections: input.connections } : {}),
  });
  const plansCharges = composePlansCharges({
    mongo,
    platformBusinessId: business.businessId,
    events: outbox,
    ...(input.patientMessages
      ? { patientWindow: (id: string) => mongo.patientWindow(id) }
      : {}),
  });
  return {
    deps: {
      ...auth,
      ...resources,
      ...plansCharges,
      chat,
      events: events.deps,
      corsOrigins: config.corsOrigins,
      trustProxyHops: input.trustProxyHops,
    },
    start: (signal) => events.start(signal),
  };
}
