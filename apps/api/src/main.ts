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
import { readApiConfig } from "@encorto/config";
import { createExchangeGate } from "./business-access.js";
import { createApiConnections, createPanelConnections } from "./connections.js";
import { createApi } from "./index.js";
import { createPanelTenants } from "./panel-tenants.js";
import { createApiWebLogin, openOptionalWebLogin } from "./web-login.js";

async function main() {
  const cfg = readApiConfig(process.env);
  const receiver = cfg.webhook ? createKapsoReceiver(cfg.webhook) : undefined;
  const business = cfg.business;
  const mongo = await connectTemplateStore(cfg.mongoUri, business);
  const payments = cfg.payments && (await mongo.openPaymentStore());
  const decodeOptOut = business && createPatientOptOutDecoder(business);
  const decodePayment = cfg.payments && createPeyReceiver(cfg.payments);
  let connected = true;
  let api: ReturnType<typeof createApi>;
  try {
    const operators =
      business &&
      operatorDirectory(
        business.businessId,
        business.phoneNumberId,
        business.phones,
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
    api = createApi({
      store: mongo.store,
      mode: cfg.mode,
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
              receive: async (
                raw: Buffer,
                headers: Record<string, string | string[] | undefined>,
                now: Date,
              ) => {
                const decoded = decodePayment(raw, headers, now);
                if (decoded.kind === "invalid")
                  return { status: decoded.status, result: "rejected" };
                if (decoded.kind === "ignored")
                  return { status: 200, result: "ignored" };
                // Cobro de una cuenta propia: el aviso va a la cola de su consultorio.
                const owner = business?.signup
                  ? await mongo.chargeOwner(decoded.event)
                  : undefined;
                const store =
                  owner && owner !== business?.businessId
                    ? await mongo.forBusiness(owner).openPaymentStore()
                    : payments;
                return {
                  status: 200,
                  result: await store.receive(decoded.event, now),
                };
              },
            },
          }
        : {}),
      ...(payments && business && operators
        ? {
            patients: {
              decode: createPatientDecoder(business),
              owner: (phone: string) => mongo.patientOwner(phone),
              isOperator: (phone: string) => {
                const [entry] = operatorDirectory(
                  business.businessId,
                  business.phoneNumberId,
                  [`52${phone}`],
                );
                return entry ? (registry?.has(entry[0]) ?? false) : false;
              },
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
              hasOperator: (id: string) => registry?.has(id) ?? false,
              decodeOperator: createOperatorDecoder({
                ...business,
                open: business.signup,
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
    await mongo.close();
    throw new Error("API startup failed");
  }
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    connected = false;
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
