// Composición completa de /v1 (API_V1=on). main.ts solo llama a `composeV1`
// con Mongo y la configuración ya leída, y arranca el sondeador de eventos con
// la señal de apagado. Cada área tiene su composición en este directorio.
import type { connectTemplateStore } from "@encorto/adapter-mongo";
import type {
  Account,
  AccountStore,
  ConnectionStore,
  TestMode,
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

export async function composeV1(input: {
  mongo: Mongo;
  mode: TestMode;
  business: Business;
  config: NonNullable<ReturnType<typeof readApiV1Config>>;
  /** Cuentas (BUSINESS_SIGNUP=on). */
  accounts?: AccountStore;
  /** `registry.add`: una cuenta recién activada opera sin esperar al refresco. */
  onActivated?: (account: Account) => void;
  /** Conexiones OAuth (config y solicitudes de la plataforma). */
  connections?: {
    config: NonNullable<ApiConfig["connections"]>;
    requests: ConnectionStore;
  };
  /** TRUST_PROXY_HOPS (IP del cliente para los topes). */
  trustProxyHops: number;
}): Promise<V1Composition> {
  const { mongo, business, config } = input;
  const outbox = await mongo.openEventOutbox();
  const events = createEventsComposition({
    outbox,
    pollMs: config.eventsPollMs,
  });
  const auth = await composeV1Auth({
    mongo,
    mode: input.mode,
    business,
    config,
    ...(input.accounts ? { accounts: input.accounts } : {}),
    ...(input.onActivated ? { onActivated: input.onActivated } : {}),
    log: (line) => console.info(line),
  });
  const resources = composeV1Resources({
    platformBusinessId: business.businessId,
    platform: mongo,
    forBusiness: (id) => mongo.forBusiness(id),
    origin: business.origin,
    ...(business.signup ? { accounts: await mongo.openAccountProfiles() } : {}),
    ...(input.connections ? { connections: input.connections } : {}),
  });
  const plansCharges = composePlansCharges({
    mongo,
    platformBusinessId: business.businessId,
    events: outbox,
  });
  return {
    deps: {
      ...auth,
      ...resources,
      ...plansCharges,
      chat: await composeChat({ mongo, events: outbox }),
      events: events.deps,
      corsOrigins: config.corsOrigins,
      trustProxyHops: input.trustProxyHops,
    },
    start: (signal) => events.start(signal),
  };
}
