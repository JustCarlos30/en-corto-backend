import {
  createKapsoReceiver,
  createOperatorDecoder,
  createPatientDecoder,
  createPatientOptOutDecoder,
  operatorDirectory,
  validKapsoSignature,
} from "@encorto/adapter-kapso";
import { connectTemplateStore } from "@encorto/adapter-mongo";
import { createPeyReceiver } from "@encorto/adapter-pey";
import { createOperatorRegistry } from "@encorto/application";
import {
  readApiConfig,
  readApiV1Config,
  readOperatorWhatsApp,
  readTrustProxyHops,
} from "@encorto/config";
import { createExchangeGate } from "./business-access.js";
import { createApiConnections, createPanelConnections } from "./connections.js";
import {
  composeV1OrUnavailable,
  type V1Composition,
} from "./http/v1/compose/index.js";
import { createApi } from "./index.js";
import { createPanelTenants } from "./panel-tenants.js";
import { createPaymentReceive } from "./payment-webhook.js";
import { createApiWebLogin, openOptionalWebLogin } from "./web-login.js";

async function main() {
  const cfg = readApiConfig(process.env);
  // API v1 (app y dashboard): sin API_V1=on no se lee ni se monta nada nuevo.
  const v1Config = readApiV1Config(process.env);
  // Proxies delante del api (2 detrás de CloudFront + ALB); 0 = remoteAddress.
  const trustProxyHops = readTrustProxyHops(process.env);
  // Un valor equivocado junta a todos en un solo tope por IP: que se vea.
  console.info(`api: TRUST_PROXY_HOPS=${trustProxyHops}`);
  // WhatsApp de la operadora: `full` (omisión) o `pointer` (solo pacientes).
  const operatorWhatsApp = readOperatorWhatsApp(process.env);
  // Se aborta al apagar: detiene el sondeador de /v1/events.
  const shutdownController = new AbortController();
  const receiver = cfg.webhook ? createKapsoReceiver(cfg.webhook) : undefined;
  const business = cfg.business;
  const mongo = await connectTemplateStore(cfg.mongoUri, business);
  const payments = cfg.payments && (await mongo.openPaymentStore());
  const decodeOptOut = business && createPatientOptOutDecoder(business);
  // Con cuentas propias, un pago a la CLABE activa del consultorio dueño del
  // cobro también se acepta (payment-webhook.ts lo compara con lo guardado).
  const decodePayment =
    cfg.payments &&
    createPeyReceiver({
      ...cfg.payments,
      tenantAccounts: Boolean(business?.signup),
    });
  let connected = true;
  let api: ReturnType<typeof createApi>;
  try {
    // Con API_V1=on, un mismo teléfono (52…/521…) da un solo operatorId.
    const canonical = { canonical: Boolean(v1Config) };
    const operators =
      business &&
      operatorDirectory(
        business.businessId,
        business.phoneNumberId,
        business.phones,
        canonical,
      );
    const authStore = business
      ? await mongo.openBusinessAuthStore()
      : undefined;
    // Operadoras fijas + cuentas activas (ADR 0017).
    const accountStore = business?.signup
      ? await mongo.openAccountStore()
      : undefined;
    const registry =
      operators && createOperatorRegistry(operators, accountStore);
    await registry?.refresh();
    registry?.start(new AbortController().signal);
    const connectionsConfig = cfg.connections;
    const requests =
      business && operators && connectionsConfig
        ? await mongo.openConnectionStore()
        : undefined;
    // Panel web de pacientes y agenda: solo con cobros y acceso configurados.
    const panel = business && operators && authStore && payments;
    // /v1 para la app móvil y el dashboard (docs/api/DECISIONS.md).
    // Si sus colecciones no abren, /v1 responde 503 y el api sigue arriba
    // (webhooks de pey y Kapso incluidos): ver v1StartupFailure en el log.
    const v1Composed =
      v1Config && business
        ? await composeV1OrUnavailable({
            mongo,
            mode: cfg.mode,
            business,
            config: v1Config,
            ...(accountStore ? { accounts: accountStore } : {}),
            ...(registry
              ? { onActivated: (account) => registry.add(account) }
              : {}),
            ...(connectionsConfig && requests
              ? { connections: { config: connectionsConfig, requests } }
              : {}),
            // Los mensajes de pacientes entran por el webhook de Kapso solo
            // con cobros configurados: sin eso, la ventana nunca se abre.
            ...(payments && operators ? { patientMessages: true } : {}),
            trustProxyHops,
          })
        : undefined;
    const v1: V1Composition | undefined =
      v1Composed === "unavailable" ? undefined : v1Composed;
    v1?.start(shutdownController.signal);
    api = createApi({
      store: mongo.store,
      mode: cfg.mode,
      ...(trustProxyHops > 0 ? { trustProxyHops } : {}),
      ...(v1 ? { v1: v1.deps } : {}),
      ...(v1Composed === "unavailable" ? { v1Unavailable: true } : {}),
      ...(payments && decodePayment
        ? {
            payments: {
              optOut: async (
                raw: Buffer,
                headers: Record<string, string | string[] | undefined>,
                now: Date,
              ) => {
                const phone = decodeOptOut?.(raw, headers, now);
                if (!phone) return false;
                await payments.optOut(phone, now);
                // Cuentas propias (ADR 0017): la baja aplica en todos los consultorios.
                if (business?.signup) await mongo.optOutEverywhere(phone, now);
                return true;
              },
              receive: createPaymentReceive({
                decode: decodePayment,
                platform: payments,
                ...(business
                  ? { platformBusinessId: business.businessId }
                  : {}),
                ...(business?.signup
                  ? {
                      tenants: {
                        owner: (event) => mongo.chargeOwner(event),
                        chargeAccount: (event) => mongo.chargeAccount(event),
                        storeFor: (owner) =>
                          mongo.forBusiness(owner).openPaymentStore(),
                        ...(accountStore ? { accounts: accountStore } : {}),
                      },
                    }
                  : {}),
              }),
            },
          }
        : {}),
      ...(payments && business && operators
        ? {
            patients: {
              decode: createPatientDecoder(business),
              owner: (phone: string) => mongo.patientOwner(phone),
              // Una operadora puede estar dada de alta como 52… o como 521….
              isOperator: (phone: string) =>
                [`52${phone}`, `521${phone}`].some((form) => {
                  const [entry] = operatorDirectory(
                    business.businessId,
                    business.phoneNumberId,
                    [form],
                    canonical,
                  );
                  return entry ? (registry?.has(entry[0]) ?? false) : false;
                }),
              enqueue: async (message, now) =>
                (await mongo.openPatientInbox()).enqueue(message, now),
            },
          }
        : {}),
      ...(business && operators && authStore
        ? {
            business: {
              businessId: business.businessId,
              origin: business.origin,
              operatorWhatsApp,
              hasOperator: (id: string) => registry?.has(id) ?? false,
              decodeOperator: createOperatorDecoder({
                ...business,
                open: business.signup,
                ...canonical,
                known: (id: string) => registry?.has(id) ?? false,
              }),
              ...(accountStore && registry
                ? { accounts: { store: accountStore, registry } }
                : {}),
              chat: await mongo.openOperatorChatStore(),
              ...(business.chatPhone ? { chatPhone: business.chatPhone } : {}),
              validDelivery: (raw, headers) =>
                validKapsoSignature(raw, headers, business.secret),
              store: authStore,
              reserveExchange: createExchangeGate(
                authStore,
                business.secret,
                business.exchangeLimits,
              ),
            },
          }
        : {}),
      ...(business && operators && connectionsConfig && requests
        ? {
            connections: createApiConnections(
              connectionsConfig,
              requests,
              business,
              cfg.mode,
              (id) => registry?.has(id) ?? operators.has(id),
              // Cuenta propia → su consultorio; operadora fija → plataforma.
              async (operatorId) => {
                const owner = registry?.get(operatorId)?.businessId;
                return owner && owner !== business.businessId
                  ? {
                      store: await mongo
                        .forBusiness(owner)
                        .openConnectionStore(),
                      businessId: owner,
                    }
                  : { store: requests, businessId: business.businessId };
              },
            ),
          }
        : {}),
      ...(panel
        ? await (async () => {
            // Conexiones y memoria del consultorio de la plataforma (ADR 0018).
            // La memoria es opcional: sin permisos en Atlas el panel la muestra
            // como no disponible y el resto de la API sigue arriba.
            const memory = await mongo.openBusinessMemory().catch(() => {
              console.error("Business memory unavailable; panel memory off");
              return undefined;
            });
            const panelConnections =
              connectionsConfig && requests
                ? createPanelConnections(
                    connectionsConfig,
                    requests,
                    business.origin,
                  )
                : undefined;
            // Entrar con Google (ADR 0020): mismo cliente OAuth que Calendar.
            // Sin permisos en Atlas para sus colecciones, Entrar con Google
            // queda apagado; el resto de la API sigue arriba.
            const webLoginStore = connectionsConfig
              ? await openOptionalWebLogin(() => mongo.openWebLoginStore())
              : undefined;
            const webLogin =
              connectionsConfig &&
              webLoginStore &&
              createApiWebLogin(
                connectionsConfig,
                webLoginStore,
                business.origin,
                (id) => registry?.has(id) ?? false,
              );
            return {
              panel,
              ...(memory ? { memory } : {}),
              ...(panelConnections ? { panelConnections } : {}),
              ...(webLogin ? { webLogin } : {}),
              // Cada cuenta propia ve solo su consultorio (ADR 0020).
              panelTenant: createPanelTenants({
                platform: {
                  store: panel,
                  ...(memory ? { memory } : {}),
                  ...(panelConnections
                    ? { connections: panelConnections }
                    : {}),
                },
                platformBusinessId: business.businessId,
                has: (id) => registry?.has(id) ?? false,
                businessOf: (id) => registry?.get(id)?.businessId,
                open: async (owner) => {
                  const stores = mongo.forBusiness(owner);
                  const [store, own, ownMemory] = await Promise.all([
                    stores.openPaymentStore(),
                    connectionsConfig && requests
                      ? stores.openConnectionStore()
                      : undefined,
                    stores.openBusinessMemory().catch(() => undefined),
                  ]);
                  return {
                    store,
                    ...(ownMemory ? { memory: ownMemory } : {}),
                    ...(connectionsConfig && requests && own
                      ? {
                          connections: createPanelConnections(
                            connectionsConfig,
                            own,
                            business.origin,
                            requests,
                          ),
                        }
                      : {}),
                  };
                },
              }),
            };
          })()
        : {}),
      ...(cfg.token ? { token: cfg.token } : {}),
      ...(receiver
        ? { receiver, replyStore: await mongo.openReplyStore() }
        : {}),
      isConnected: async () => {
        if (!connected) return false;
        await mongo.store.get("__health__");
        return true;
      },
    });
  } catch {
    shutdownController.abort();
    await mongo.close();
    throw new Error("API startup failed");
  }
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    connected = false;
    shutdownController.abort();
    const deadline = setTimeout(() => {
      api.closeAllConnections();
      process.exitCode = 1;
    }, 10_000);
    deadline.unref();
    try {
      await new Promise<void>((resolve) => api.close(() => resolve()));
      await mongo.close();
    } catch {
      console.error("API shutdown failed");
      process.exitCode = 1;
    } finally {
      clearTimeout(deadline);
    }
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  try {
    await new Promise<void>((resolve, reject) => {
      api.once("error", reject);
      api.listen(cfg.port, "0.0.0.0", resolve);
    });
  } catch {
    await shutdown();
    throw new Error("API startup failed");
  }
}

void main().catch(() => {
  console.error("API startup failed");
  process.exitCode = 1;
});
