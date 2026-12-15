import { createCepVerifier } from "@encorto/adapter-cep";
import {
  createKapsoPatientSender,
  createKapsoTemplateSender,
  createMediaDownloader,
  kapsoChatScope,
  operatorDirectory,
  sendKapsoTyping,
} from "@encorto/adapter-kapso";
import { createProposalInterpreter } from "@encorto/adapter-llm";
import { connectTemplateStore } from "@encorto/adapter-mongo";
import {
  createPeyGateway,
  createPreviewPeyGateway,
} from "@encorto/adapter-pey";
import type { ChatTask } from "@encorto/application";
import {
  answerProspect,
  createOperatorRegistry,
  handleWebLogin,
  isWebLoginOperation,
  operatorPointer,
  type PaymentStore,
  POINTER_WINDOW_MS,
  requestGoogleLink,
  sendNextGoogleLinkPrompt,
  strangerPointer,
} from "@encorto/application";
import {
  readBankRegistration,
  readOperatorWhatsApp,
  readWorkerConfig,
  readWorkerV1Config,
} from "@encorto/config";
import {
  createOperatorReply,
  openOptionalWebLogin,
} from "./business-access.js";
import { composeOtpDelivery } from "./compose/app-auth.js";
import { composeBankRegistration } from "./compose/bank.js";
import { composeAppChat } from "./compose/chat.js";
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

// Construye los adapters de pagos (PEY, LLM, medios, CEP, recordatorios).
function paymentFlows(
  cfg: WorkerConfig,
  store: PaymentStore,
  notify: (operatorId: string, id: string, text: string) => Promise<void>,
  hasOperator: (id: string) => boolean,
  extras: Pick<
    PaymentPorts,
    | "assistant"
    | "connections"
    | "linkGoogle"
    | "events"
    | "yaCayoTemplate"
    | "chargeUpdated"
    | "chargeRequests"
    | "pointer"
    | "patientWindow"
    | "soul"
  >,
  clinicOf: (operatorId: string) => Promise<string | undefined>,
  patientFlow: boolean,
  /** Cobros a la cuenta propia ya activa (BANK_ROUTING=on). */
  bankAccountFor?: Parameters<typeof createPeyGateway>[0]["bankAccountFor"],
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
            ...(bankAccountFor ? { bankAccountFor } : {}),
          })
        : createPreviewPeyGateway(),
    llm: config.llm ? createProposalInterpreter(config.llm) : undefined,
    download: createMediaDownloader({
      apiKey: kapsoApiKey,
      phoneNumberId: business.phoneNumberId,
      hosts: config.mediaHosts,
    }),
    verifyCep: createCepVerifier(),
    simulated: cfg.mode === "preview",
    reminderTemplate: config.reminderTemplate,
    cep: config.cep,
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
    notify,
    hasOperator,
    now: () => new Date(),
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
  // WhatsApp de la operadora: `full` (omisión) o `pointer` (solo pacientes:
  // sin asistente por WhatsApp ni avisos de texto libre; todo va a la app).
  const pointer = readOperatorWhatsApp(process.env) === "pointer";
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
    // La sesión del chat y la web comparten business_auth_requests: el
    // almacén abre sus índices aunque el worker ya no emite enlaces.
    business && (await mongo.openBusinessAuthStore());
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
    const registry = directory && createOperatorRegistry(directory, accounts);
    await registry?.refresh();
    registry?.start(controller.signal);
    const hasOperator = (id: string) => registry?.has(id) ?? false;
    // Nombre del consultorio que ve el paciente (cuentas propias, ADR 0017).
    const clinicOf = async (operatorId: string) =>
      (await accounts?.get(operatorId).catch(() => null))?.profile?.clinic ||
      undefined;
    const reply =
      business &&
      createOperatorReply({
        ...business,
        canonical,
        phoneOf: async (id) =>
          registry?.get(id)?.phone ?? (await accounts?.get(id))?.phone,
      });
    // ── API v1: outbox de eventos, push, «¡Ya cayó!», chat y códigos ──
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
          })
        : undefined;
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
    // Los enlaces de Conectar viven en la plataforma; cada consultorio guarda
    // sus propias conexiones (ADR 0017 y 0018).
    const connectionRequests =
      business && cfg.connections
        ? await mongo.openConnectionStore()
        : undefined;
    // Las desconexiones pedidas desde el panel web (solo la plataforma tiene
    // panel) se atienden aquí: el worker es el único que descifra el token.
    const platformConnections =
      business && cfg.connections && connectionRequests
        ? createConnectionFlows(
            cfg.connections,
            {
              requests: connectionRequests,
              connections: connectionRequests,
              queue: connectionRequests,
            },
            business,
            cfg.mode,
          )
        : undefined;
    // Entrar con Google (ADR 0020): solo con panel (cobros) y cliente OAuth.
    // Sin permisos en Atlas para sus colecciones queda apagado: «Vincular
    // Google» contesta que no está activado y lo demás sigue.
    const webLogin =
      business && cfg.connections && cfg.payments
        ? await openOptionalWebLogin(() => mongo.openWebLoginStore())
        : undefined;
    const linkGoogle =
      webLogin && business
        ? (task: ChatTask) =>
            requestGoogleLink({
              store: webLogin,
              operatorId: task.operatorId,
              origin: business.origin,
              now: new Date(),
            })
        : undefined;
    // Una falla aquí (p. ej. permisos de Atlas) apaga solo el flujo de cita
    // (sin invitaciones ni respuestas), no los cobros ni el chat de la operadora.
    const patientInbox =
      cfg.payments?.patientFlow && business
        ? await mongo.openPatientInbox().catch(() => {
            console.error("Patient inbox unavailable; patient flow paused");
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
            reply,
            hasOperator,
            {
              ...(platformAssistant ? { assistant: platformAssistant } : {}),
              ...(platformConnections
                ? { connections: platformConnections }
                : {}),
              ...(linkGoogle ? { linkGoogle } : {}),
              ...(await v1Ports(business.businessId, mongo, platformStore)),
              ...(pointer ? { pointer } : {}),
              // Ventana de 24 h con los pacientes (pasos `Mensaje`, aviso al
              // mover una cita): mismo `patient_inbox` que llena el api.
              patientWindow: mongo.patientWindow(business.businessId),
              // Alma del equipo (D18): el worker solo lee business_soul.
              soul: await mongo.openBusinessSoul(),
            },
            clinicOf,
            Boolean(patientInbox),
            bank?.bankAccountFor,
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
            { requests: connectionRequests, connections: own, queue: own },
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
      if (!flows && reply) {
        const stores = mongo.forBusiness(businessId);
        flows = (async () => {
          const connections = await connectionsOf(businessId);
          const store = await stores.openPaymentStore();
          return paymentFlows(
            cfg,
            store,
            reply,
            hasOperator,
            {
              assistant: await stores.openAssistantStore(),
              ...(connections ? { connections } : {}),
              ...(linkGoogle ? { linkGoogle } : {}),
              ...(await v1Ports(businessId, stores, store)),
              ...(pointer ? { pointer } : {}),
              patientWindow: mongo.patientWindow(businessId),
              soul: await stores.openBusinessSoul(),
            },
            clinicOf,
            Boolean(patientInbox),
            bank?.bankAccountFor,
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
        const businessId = registry?.get(task.operatorId)?.businessId;
        return businessId
          ? (await tenantFlows(businessId)).operation(task, allowed)
          : payments.operation(task, allowed);
      });
    // Chat de la app (D6): mismo `operation`, sin envolver, para las tareas de
    // la app; los turnos de WhatsApp también quedan en el historial.
    const appChat =
      v1 && business && outbox
        ? composeAppChat({
            stores: await mongo.openAppChat(),
            events: outbox,
            appSessions: await mongo.openAppSessionStore(),
            hasOperator,
            businessOf: (id) =>
              registry?.get(id)?.businessId ?? business.businessId,
            ...(rawOperation ? { operation: rawOperation } : {}),
          })
        : undefined;
    const operation =
      rawOperation && appChat
        ? appChat.recordWhatsApp(rawOperation)
        : rawOperation;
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
    // Códigos para entrar a la app (D2): solo en live con plantilla aprobada.
    const processOtp = v1
      ? await composeOtpDelivery({
          mongo,
          mode: cfg.mode,
          business:
            business && "apiKey" in business
              ? {
                  phoneNumberId: business.phoneNumberId,
                  apiKey: business.apiKey,
                }
              : undefined,
          config: v1,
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
    const prospectPlanner = cfg.payments?.llm
      ? createProposalInterpreter(cfg.payments.llm).plan
      : undefined;
    const prospect =
      accounts && platformAssistant && business
        ? (task: ChatTask) =>
            answerProspect({
              task,
              accounts,
              assistant: platformAssistant,
              ...(prospectPlanner ? { planner: prospectPlanner } : {}),
              now: new Date(),
              // Activa al instante en este proceso, sin esperar al refresco.
              onActivated: (account) => registry?.add(account),
            })
        : undefined;
    const patientScope =
      business && cfg.testRecipient
        ? kapsoChatScope(business.phoneNumberId, cfg.testRecipient, cfg.mode)
        : undefined;
    const replies = patientScope ? await mongo.openReplyStore() : undefined;
    await runWorker({
      store: mongo.store,
      mode: cfg.mode,
      sender,
      templatesEnabled: templatesEnabled(Boolean(business), cfg.mode, sender),
      ...(business && chat && directory && reply
        ? {
            processChat: createOperatorChatTask({
              chat,
              ...(operation ? { operation } : {}),
              ...(prospect ? { prospect } : {}),
              mode: cfg.mode,
              templates: mongo.store,
              claimTemplate: mongo.claimChatTemplateById,
              sender,
              hasOperator,
              usage: mongo.usage,
              ...(patientScope && replies
                ? { patientReplies: { store: replies, scope: patientScope } }
                : {}),
              reply,
              // Sin reserva atómica no se contesta nada (nunca un bucle).
              ...(pointer
                ? {
                    pointer: {
                      reserve: (id: string, now: Date) =>
                        chat.reservePointer
                          ? chat.reservePointer(id, now, POINTER_WINDOW_MS)
                          : Promise.resolve(false),
                      operator: operatorPointer(business.origin),
                      stranger: strangerPointer,
                    },
                  }
                : {}),
              ...(webLogin
                ? {
                    webLogin: {
                      panel: `${business.origin}/panel`,
                      handle: async (task: ChatTask) =>
                        isWebLoginOperation(task.operation)
                          ? handleWebLogin({
                              store: webLogin,
                              operation: task.operation,
                              operatorId: task.operatorId,
                              origin: business.origin,
                              now: new Date(),
                            })
                          : "Solicitud inválida.",
                    },
                  }
                : {}),
              ...(cfg.mode === "live" && "apiKey" in business && business.apiKey
                ? {
                    typing: async (task) => {
                      if (task.waMessageId)
                        await sendKapsoTyping(
                          business.apiKey,
                          business.phoneNumberId,
                          task.waMessageId,
                        );
                    },
                  }
                : {}),
            }),
          }
        : {}),
      // «Vincular Google» se confirma con «Sí vincular» por WhatsApp; en modo
      // pointer esa respuesta ya no se atiende, así que no se pregunta.
      ...(webLogin && reply && !pointer
        ? {
            processWebLogin: () =>
              sendNextGoogleLinkPrompt({
                store: webLogin,
                send: reply,
                now: new Date(),
              }),
          }
        : {}),
      ...(maintain ? { processPayments: maintain } : {}),
      ...(appChat ? { processAppChat: appChat.processAppChat } : {}),
      ...(processPush ? { processPush } : {}),
      ...(processOtp ? { processOtp } : {}),
      ...(bank ? { processBanks: bank.processBanks } : {}),
      pollMs: cfg.pollMs,
      signal: controller.signal,
      onError: () => console.error("Worker processing failed"),
    });
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    await mongo.close();
  }
}

void main().catch(() => {
  console.error("Worker stopped unexpectedly");
  process.exitCode = 1;
});
