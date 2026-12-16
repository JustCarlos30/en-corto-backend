import {
  createKapsoPatientSender,
  createKapsoTemplateSender,
  operatorDirectory,
} from "@encorto/adapter-kapso";
import { createProposalInterpreter } from "@encorto/adapter-llm";
import { connectTemplateStore } from "@encorto/adapter-mongo";
import {
  createPeyGateway,
  createPreviewPeyGateway,
} from "@encorto/adapter-pey";
import type { ChatTask } from "@encorto/application";
import {
  businessFactsOf,
  createDemoBudget,
  createOperatorRegistry,
  type DepositHabit,
  errorTag,
  googleOperatorId,
  operatorPointer,
  type PaymentStore,
  POINTER_WINDOW_MS,
  rateLimitedLog,
  type SoulReader,
  saveDepositHabit,
  saveUnconfirmedHabit,
  strangerPointer,
  type UnconfirmedAlertHours,
} from "@encorto/application";
import {
  readBankRegistration,
  readWorkerConfig,
  readWorkerV1Config,
} from "@encorto/config";
import { createOperatorReply } from "./business-access.js";
import { composeBankRegistration } from "./compose/bank.js";
import { composeAppChat, registryAccess } from "./compose/chat.js";
import {
  createPushStep,
  createYaCayoTemplate,
  paymentNoticePorts,
} from "./compose/notifications.js";
import { chargeUpdatedPublisher } from "./compose/plans.js";
import { v1StoresReady } from "./compose/v1-stores.js";
import { type ConnectionFlows, createConnectionFlows } from "./connections.js";
import { runWorker } from "./index.js";
import { createPaymentFlows } from "./payments/flows.js";
import type { PaymentPorts } from "./payments/ports.js";
import { createOperatorChatTask } from "./tasks/operator-chat.js";
import { templatesEnabled } from "./tasks/templates.js";

type WorkerConfig = ReturnType<typeof readWorkerConfig>;

// Fallas repetidas (cada ciclo del sondeo) salen una vez por minuto y por
// motivo; ver log-line.ts en application (sin datos personales).
const logOnce = rateLimitedLog((line) => console.error(line));

/**
 * El asistente contesta sin alma si no puede leerla (p. ej. sin FIND en
 * business_soul); aquí solo se deja constancia de por qué.
 */
const soulReader = (soul: SoulReader): SoulReader => ({
  get: () =>
    soul.get().catch((error: unknown) => {
      const tag = errorTag(error);
      logOnce(`soul ${tag}`, `Soul unavailable; answering without it: ${tag}`);
      throw error;
    }),
});

// Construye los adapters de pagos (PEY, LLM, recordatorios).
function paymentFlows(
  cfg: WorkerConfig,
  store: PaymentStore,
  hasOperator: (id: string) => boolean,
  extras: Pick<
    PaymentPorts,
    | "assistant"
    | "connections"
    | "events"
    | "yaCayoTemplate"
    | "chargeUpdated"
    | "chargeRequests"
    | "patientWindow"
    | "soul"
    | "business"
    | "alertAccounts"
    | "chat"
    | "setUnconfirmedAlert"
    | "demoBudget"
  >,
  clinicOf: (operatorId: string) => Promise<string | undefined>,
  patientFlow: boolean,
  /** Cobros a la CLABE propia ya activa (BANK_ROUTING=on|required). */
  bank?: Pick<
    ReturnType<typeof composeBankRegistration>,
    "gatewayRouting" | "canCharge"
  >,
) {
  const config = cfg.payments;
  const business = cfg.business;
  if (!config || !business) throw new Error("Payments configuration required");
  const kapsoApiKey = "apiKey" in business ? business.apiKey : "";
  return createPaymentFlows({
    store,
    gateway:
      cfg.mode === "live"
        ? createPeyGateway({
            ...config,
            ...bank?.gatewayRouting,
          })
        : createPreviewPeyGateway(),
    llm: config.llm ? createProposalInterpreter(config.llm) : undefined,
    simulated: cfg.mode === "preview",
    reminderTemplate: config.reminderTemplate,
    sendReminder: async (phone) => {
      if (!config.reminderTemplate || !kapsoApiKey) return false;
      const sender = createKapsoTemplateSender({
        apiKey: kapsoApiKey,
        phoneNumberId: business.phoneNumberId,
        recipient: `52${phone}`,
        language: config.templateLanguage,
        names: {
          recordatorio: config.reminderTemplate,
          confirmacion: config.reminderTemplate,
        },
      });
      return (await sender.send("recordatorio")).status === "accepted";
    },
    hasOperator,
    ...(bank?.canCharge ? { canCharge: bank.canCharge } : {}),
    now: () => new Date(),
    log: logOnce,
    ...extras,
    // Flujo de cita (PATIENT_FLOW=on): en preview no se escribe a nadie.
    ...(patientFlow && (kapsoApiKey || cfg.mode === "preview")
      ? {
          patients: {
            send: createKapsoPatientSender({
              apiKey: kapsoApiKey,
              phoneNumberId: business.phoneNumberId,
              language: config.templateLanguage,
              templates: config.appointmentTemplates,
              // QR que WhatsApp no aceptaría y acuses de leído fallidos (D28).
              log: logOnce,
            }),
            clinic: async (charge) =>
              (await clinicOf(charge.operatorId)) ?? "tu consultorio",
          },
        }
      : {}),
  });
}

// Composition root: lee config, crea adapters e inyecta puertos en el bucle.
async function main() {
  const cfg = readWorkerConfig(process.env);
  // API v1 (app y dashboard): sin API_V1=on no se lee ni corre nada nuevo.
  const v1Config = readWorkerV1Config(process.env);
  // Registro de la CLABE en pey (BANK_REGISTRATION, por omisión apagado).
  const bankConfig = readBankRegistration(process.env, cfg.mode);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const business = cfg.business;
  const mongo = await connectTemplateStore(cfg.mongoUri, business);
  try {
    // Si las colecciones de v1 no abren, sus tareas quedan apagadas (con una
    // línea de error) y los cobros siguen; ver compose/v1-stores.ts.
    const v1 =
      v1Config && (!business || (await v1StoresReady(mongo)))
        ? v1Config
        : undefined;
    const sender =
      cfg.mode === "live" && cfg.kapso
        ? createKapsoTemplateSender(cfg.kapso)
        : null;
    // Prospectos y cuentas propias (ADR 0017).
    const accounts = business?.signup
      ? await mongo.openAccountStore()
      : undefined;
    const chat = business && (await mongo.openOperatorChatStore());
    // Con API_V1=on, un mismo teléfono (52…/521…) da un solo operatorId.
    const canonical = Boolean(v1Config);
    const directory =
      business &&
      operatorDirectory(
        business.businessId,
        business.phoneNumberId,
        business.phones,
        { canonical },
      );
    // Fijas que entran con Google (BUSINESS_OPERATOR_EMAILS, D19): operan en
    // el consultorio de la plataforma, sin teléfono (sin WhatsApp).
    const registry =
      directory &&
      createOperatorRegistry(
        new Map([
          ...directory,
          ...business.operatorEmails.map(
            (email) =>
              [googleOperatorId(business.businessId, email), ""] as const,
          ),
        ]),
        accounts,
      );
    await registry?.refresh();
    registry?.start(controller.signal);
    const hasOperator = (id: string) => registry?.has(id) ?? false;
    // Nombre del consultorio que ve el paciente (cuentas propias, ADR 0017).
    const clinicOf = async (operatorId: string) =>
      (await accounts?.get(operatorId).catch(() => null))?.profile?.clinic ||
      undefined;
    // Precio, anticipo y tipo del negocio para el asistente (solo cuentas propias).
    const businessOf = async (operatorId: string) => {
      const profile = (await accounts?.get(operatorId).catch(() => null))
        ?.profile;
      return profile ? businessFactsOf(profile) : null;
    };
    // `Recuerda Anticipo | …` aprobado: el worker deja ese anticipo como el
    // habitual de la cuenta (solo `profile.depositMinor/depositPercent`, D27).
    const depositOf = accounts
      ? (habit: DepositHabit, operatorId: string) =>
          saveDepositHabit(accounts, operatorId, habit, new Date())
      : undefined;
    // `Recuerda Citas sin confirmar | …` aprobado: el worker deja el aviso de
    // la cuenta (solo `settings.unconfirmedAlertHours`, D30).
    const unconfirmedOf = accounts
      ? (hours: UnconfirmedAlertHours, operatorId: string) =>
          saveUnconfirmedHabit(accounts, operatorId, hours, new Date())
      : undefined;
    const reply =
      business &&
      createOperatorReply({
        ...business,
        canonical,
        phoneOf: async (id) =>
          registry?.get(id)?.phone ?? (await accounts?.get(id))?.phone,
      });
    // D36: tope de gasto de la demo por cuenta (modelo y plantillas). Sin
    // DEMO_BUDGET_USD (o sin cuentas propias) no existe y nada cambia.
    const demoBudget = accounts
      ? createDemoBudget({
          config: cfg.demoBudget,
          accounts,
          log: (line) => console.error(line),
        })
      : undefined;
    // ── API v1: outbox de eventos, push, «¡Ya cayó!» y chat ──
    const outbox = v1 && business ? await mongo.openEventOutbox() : undefined;
    const yaCayo =
      v1 && business
        ? createYaCayoTemplate({
            config: v1.push,
            mode: cfg.mode,
            ...("apiKey" in business ? { apiKey: business.apiKey } : {}),
            phoneNumberId: business.phoneNumberId,
            phoneOf: async (id) =>
              registry?.get(id)?.phone ?? (await accounts?.get(id))?.phone,
            ...(demoBudget ? { budget: demoBudget } : {}),
          })
        : undefined;
    // Historial del chat de la app: respuestas del asistente y, desde D30,
    // los mensajes del equipo (oferta y aviso de citas sin confirmar).
    const appChatStores =
      v1 && business && outbox ? await mongo.openAppChat() : undefined;
    // D30: ajustes de cuenta y mensajes del equipo (solo cuentas propias).
    const alertPorts: Pick<
      PaymentPorts,
      "alertAccounts" | "chat" | "setUnconfirmedAlert" | "demoBudget"
    > = {
      ...(accounts ? { alertAccounts: accounts } : {}),
      ...(demoBudget ? { demoBudget } : {}),
      ...(appChatStores ? { chat: appChatStores.history } : {}),
      ...(unconfirmedOf ? { setUnconfirmedAlert: unconfirmedOf } : {}),
    };
    /** Puertos v1 de los flujos de pagos de un consultorio. */
    const v1Ports = async (
      businessId: string,
      stores: Pick<typeof mongo, "openChargeRequests">,
      store: PaymentStore,
    ): Promise<
      Pick<
        PaymentPorts,
        "events" | "yaCayoTemplate" | "chargeUpdated" | "chargeRequests"
      >
    > =>
      outbox
        ? {
            ...paymentNoticePorts({
              outbox,
              businessId,
              ...(yaCayo ? { template: yaCayo } : {}),
            }),
            chargeUpdated: chargeUpdatedPublisher({
              businessId,
              store,
              events: outbox,
            }),
            chargeRequests: await stores.openChargeRequests(),
          }
        : {};
    const bank =
      bankConfig && accounts
        ? composeBankRegistration({
            config: bankConfig,
            accounts,
            store: await mongo.openBankRegistrationStore(),
            // API v1: `bank.updated` para la app y el dashboard.
            ...(outbox ? { events: outbox } : {}),
          })
        : undefined;
    const platformAssistant =
      cfg.payments && business ? await mongo.openAssistantStore() : undefined;
    // Conexiones de la plataforma (operadoras fijas); cada cuenta propia
    // guarda las suyas en su consultorio (ADR 0017 y 0018).
    const connectionRequests =
      business && cfg.connections
        ? await mongo.openConnectionStore()
        : undefined;
    // Las desconexiones pedidas desde /v1 se atienden aquí: el worker es el
    // único que descifra el token.
    const platformConnections =
      business && cfg.connections && connectionRequests
        ? createConnectionFlows(
            cfg.connections,
            { connections: connectionRequests, queue: connectionRequests },
            business,
            cfg.mode,
          )
        : undefined;
    // Una falla aquí (p. ej. permisos de Atlas) apaga solo el flujo de cita
    // (sin invitaciones ni respuestas), no los cobros ni el chat de la operadora.
    const patientInbox =
      cfg.payments?.patientFlow && business
        ? await mongo.openPatientInbox().catch((error: unknown) => {
            console.error(
              `Patient inbox unavailable; patient flow paused: ${errorTag(error)}`,
            );
            return undefined;
          })
        : undefined;
    const platformStore =
      cfg.payments && reply && directory
        ? await mongo.openPaymentStore()
        : undefined;
    const payments =
      cfg.payments && reply && directory && business && platformStore
        ? paymentFlows(
            cfg,
            platformStore,
            hasOperator,
            {
              ...(platformAssistant ? { assistant: platformAssistant } : {}),
              ...(platformConnections
                ? { connections: platformConnections }
                : {}),
              ...(await v1Ports(business.businessId, mongo, platformStore)),
              // Ventana de 24 h con los pacientes (pasos `Mensaje`, aviso al
              // mover una cita): mismo `patient_inbox` que llena el api.
              patientWindow: mongo.patientWindow(business.businessId),
              // Alma del equipo (D18): el worker solo lee business_soul.
              soul: soulReader(await mongo.openBusinessSoul()),
              business: businessOf,
              ...(depositOf ? { setDeposit: depositOf } : {}),
              ...alertPorts,
            },
            clinicOf,
            Boolean(patientInbox),
            bank,
          )
        : undefined;
    // Cada cuenta activa opera su propio consultorio (ADR 0017), también sus
    // conexiones: las desconexiones que pide desde su panel se atienden aquí
    // (ADR 0020). Las solicitudes de un uso siguen en la plataforma.
    const tenantConnections = new Map<
      string,
      Promise<ConnectionFlows | undefined>
    >();
    const connectionsOf = (businessId: string) => {
      let flows = tenantConnections.get(businessId);
      if (!flows) {
        flows = (async () => {
          if (!business || !cfg.connections || !connectionRequests) return;
          const own = await mongo.forBusiness(businessId).openConnectionStore();
          return createConnectionFlows(
            cfg.connections,
            { connections: own, queue: own },
            { businessId, origin: business.origin },
            cfg.mode,
          );
        })();
        flows.catch(() => tenantConnections.delete(businessId));
        tenantConnections.set(businessId, flows);
      }
      return flows;
    };
    type Flows = NonNullable<typeof payments>;
    const tenants = new Map<string, Promise<Flows>>();
    const tenantFlows = (businessId: string) => {
      let flows = tenants.get(businessId);
      if (!flows) {
        const stores = mongo.forBusiness(businessId);
        flows = (async () => {
          const connections = await connectionsOf(businessId);
          const store = await stores.openPaymentStore();
          return paymentFlows(
            cfg,
            store,
            hasOperator,
            {
              assistant: await stores.openAssistantStore(),
              ...(connections ? { connections } : {}),
              ...(await v1Ports(businessId, stores, store)),
              patientWindow: mongo.patientWindow(businessId),
              soul: soulReader(await stores.openBusinessSoul()),
              business: businessOf,
              ...(depositOf ? { setDeposit: depositOf } : {}),
              ...alertPorts,
            },
            clinicOf,
            Boolean(patientInbox),
            bank,
          );
        })();
        flows.catch(() => tenants.delete(businessId));
        tenants.set(businessId, flows);
      }
      if (!flows) throw new Error("Payments configuration required");
      return flows;
    };
    // El `operation` de siempre: rutea al consultorio de la operadora.
    const rawOperation =
      payments &&
      (async (task: ChatTask, allowed: () => Promise<boolean>) => {
        // `lookup`: una cuenta recién activada aún no está en memoria.
        const businessId = (await registry?.lookup(task.operatorId))
          ?.businessId;
        return businessId
          ? (await tenantFlows(businessId)).operation(task, allowed)
          : payments.operation(task, allowed);
      });
    // Chat de la app (D6): el asistente de la operadora vive aquí.
    const appChat =
      v1 && business && outbox && appChatStores
        ? composeAppChat({
            stores: appChatStores,
            events: outbox,
            appSessions: await mongo.openAppSessionStore(),
            ...registryAccess(registry, business.businessId),
            ...(rawOperation ? { operation: rawOperation } : {}),
          })
        : undefined;
    // Push con Expo (D5) a los dispositivos de la operadora.
    const devices = outbox ? await mongo.openDeviceStore() : undefined;
    const processPush =
      v1 && outbox && devices
        ? createPushStep({
            config: v1.push,
            // En preview el push no sale a Expo (solo queda en el log).
            mode: cfg.mode,
            outbox,
            devices: () => devices,
            onError: () => console.error("Push failed"),
          })
        : undefined;
    const maintain =
      payments &&
      (async () => {
        // Desconexiones del panel antes que nada: la operadora ya quitó el
        // acceso y su token no debe seguir en uso. Una falla aquí no detiene
        // el resto del ciclo (se reintenta en el siguiente).
        await platformConnections?.disconnectRequested().catch(() => {
          console.error("Panel disconnects failed; retrying next tick");
        });
        // Luego los mensajes de pacientes: son conversaciones en vivo.
        for (let i = 0; patientInbox && i < 20; i++) {
          const message = await patientInbox.claim(new Date());
          if (!message) break;
          try {
            const flows =
              business && message.businessId !== business.businessId
                ? await tenantFlows(message.businessId)
                : payments;
            await flows.patient(message);
          } finally {
            await patientInbox.finish(message.id, new Date());
          }
        }
        // Mensajes que solo abrieron la ventana: palomitas azules, sin
        // «escribiendo…» (D28). Mejor esfuerzo: una falla no frena el ciclo.
        for (let i = 0; patientInbox?.claimReadReceipt && i < 20; i++) {
          const receipt = await patientInbox
            .claimReadReceipt(new Date())
            .catch(() => null);
          if (!receipt) break;
          try {
            const flows =
              business && receipt.businessId !== business.businessId
                ? await tenantFlows(receipt.businessId)
                : payments;
            await flows.seen(receipt);
          } catch {
            // Sin acuse: no pasa nada (el siguiente mensaje lo marca).
          }
        }
        await payments.maintain();
        const ids = new Set(
          (registry?.businesses() ?? []).flatMap(([, e]) =>
            e.businessId ? [e.businessId] : [],
          ),
        );
        for (const id of ids) {
          await (await connectionsOf(id))?.disconnectRequested().catch(() => {
            console.error("Panel disconnects failed; retrying next tick");
          });
          await (await tenantFlows(id)).maintain();
        }
      });
    await runWorker({
      store: mongo.store,
      mode: cfg.mode,
      sender,
      templatesEnabled: templatesEnabled(Boolean(business), cfg.mode, sender),
      ...(business && chat && directory && reply
        ? {
            processChat: createOperatorChatTask({
              chat,
              hasOperator,
              reply,
              // Sin reserva atómica no se contesta nada (nunca un bucle).
              reserve: (id: string, now: Date) =>
                chat.reservePointer
                  ? chat.reservePointer(id, now, POINTER_WINDOW_MS)
                  : Promise.resolve(false),
              operator: operatorPointer(business.origin),
              stranger: strangerPointer,
            }),
          }
        : {}),
      ...(maintain ? { processPayments: maintain } : {}),
      ...(appChat ? { processAppChat: appChat.processAppChat } : {}),
      ...(processPush ? { processPush } : {}),
      ...(bank ? { processBanks: bank.processBanks } : {}),
      pollMs: cfg.pollMs,
      signal: controller.signal,
      onError: (task, error) => {
        const tag = errorTag(error);
        logOnce(
          `task ${task} ${tag}`,
          `Worker processing failed: task=${task} ${tag}`,
        );
      },
    });
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    await mongo.close();
  }
}

void main().catch((error: unknown) => {
  console.error(`Worker stopped unexpectedly: ${errorTag(error)}`);
  process.exitCode = 1;
});
