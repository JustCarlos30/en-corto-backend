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
import {
  createOperatorRegistry,
  errorTag,
  googleAccountId,
  googleOperatorId,
  testLoginLinkDigest,
} from "@encorto/application";
import {
  readApiConfig,
  readApiV1Config,
  readTrustProxyHops,
} from "@encorto/config";
import { createExchangeGate } from "./business-access.js";
import { createApiConnections } from "./connections.js";
import {
  composeV1OrUnavailable,
  type V1Composition,
} from "./http/v1/compose/index.js";
import { createApi } from "./index.js";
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
    // Operadoras fijas que entran con Google (BUSINESS_OPERATOR_EMAILS, D19):
    // mismo consultorio que las fijas por teléfono, sin teléfono.
    const emailOperators = new Map(
      (business?.operatorEmails ?? []).map((email) => [
        email,
        googleOperatorId(business?.businessId ?? "", email),
      ]),
    );
    const registry =
      operators &&
      createOperatorRegistry(
        new Map([
          ...operators,
          ...[...emailOperators.values()].map((id) => [id, ""] as const),
        ]),
        accountStore,
      );
    await registry?.refresh();
    registry?.start(new AbortController().signal);
    const connectionsConfig = cfg.connections;
    const requests =
      business && operators && connectionsConfig
        ? await mongo.openConnectionStore()
        : undefined;
    // Entrar con Google (ADR 0020), vía secundaria del dashboard en /app/: con
    // cobros, acceso y el mismo cliente OAuth que Calendar. Sin permisos en
    // Atlas para sus colecciones queda apagado; el resto de la API sigue.
    const webLoginStore =
      business && operators && authStore && payments && cfg.connections
        ? await openOptionalWebLogin(() => mongo.openWebLoginStore())
        : undefined;
    const webLogin =
      cfg.connections &&
      business &&
      webLoginStore &&
      createApiWebLogin(
        cfg.connections,
        webLoginStore,
        business.origin,
        (id) => registry?.has(id) ?? false,
        {
          operatorForEmail: (email) => emailOperators.get(email),
          ...(accountStore
            ? {
                signup: {
                  accounts: accountStore,
                  accountId: (sub: string) =>
                    googleAccountId(business.businessId, sub),
                  // CLABE reservada (D22): correo verificado de sus dueños.
                  platformClabeOwner: (email: string) =>
                    business.platformClabe?.ownerEmails.includes(email) ===
                    true,
                  // Usuarios de prueba enlazados a esta cuenta (D23): sin
                  // TEST_LOGIN_USERS da [] y quita los que hubiera.
                  testLoginLinks: (email: string) =>
                    (v1Config?.testLoginUsers ?? [])
                      .filter((user) => user.linkTo === email)
                      .map((user) =>
                        testLoginLinkDigest(business.businessId, user.email),
                      ),
                },
              }
            : {}),
        },
      );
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
            // Canje del código de Entrar con Google (D19).
            ...(webLogin && webLoginStore
              ? { googleLogin: webLoginStore }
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
              // Ventana de 24 h: un paciente sin cita abierta que escribe
              // («Hola») también la abre. Mismos permisos de Atlas de hoy
              // (FIND payment_patients, INSERT patient_inbox).
              known: (phone: string) => mongo.patientBusiness(phone),
              recordInbound: async (message, now) =>
                (await mongo.openPatientInbox()).recordInbound(message, now),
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
                ...canonical,
                known: (id: string) => registry?.has(id) ?? false,
              }),
              ...(accountStore && registry
                ? { accounts: { store: accountStore, registry } }
                : {}),
              chat: await mongo.openOperatorChatStore(),
              validDelivery: (raw, headers) =>
                validKapsoSignature(raw, headers, business.secret),
              reserveExchange: createExchangeGate(
                authStore,
                business.secret,
                business.exchangeLimits,
              ),
            },
          }
        : {}),
      ...(business && operators && connectionsConfig && requests
        ? { connections: createApiConnections(requests, business.origin) }
        : {}),
      ...(webLogin ? { webLogin } : {}),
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
  } catch (error) {
    shutdownController.abort();
    await mongo.close();
    // Solo la clase y el código: el mensaje del driver puede traer la URI.
    console.error(`API startup step failed: ${errorTag(error)}`);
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

void main().catch((error: unknown) => {
  console.error(`API startup failed: ${errorTag(error)}`);
  process.exitCode = 1;
});
