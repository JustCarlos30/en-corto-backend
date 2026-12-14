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
  type PaymentStore,
  answerProspect,
  createOperatorRegistry,
  handleWebLogin,
  isWebLoginOperation,
  requestGoogleLink,
  sendNextGoogleLinkPrompt,
} from "@encorto/application";
import { readWorkerConfig } from "@encorto/config";
import {
  createOperatorReply,
  openOptionalWebLogin,
} from "./business-access.js";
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
  extras: Pick<PaymentPorts, "assistant" | "connections" | "linkGoogle">,
  clinicOf: (operatorId: string) => Promise<string | undefined>,
  patientFlow: boolean,
) {
  const config = cfg.payments;
  const business = cfg.business;
  if (!config || !business) throw new Error("Payments configuration required");
  const kapsoApiKey = "apiKey" in business ? business.apiKey : "";
  return createPaymentFlows({
    store,
    gateway:
      cfg.mode === "live"
        ? createPeyGateway(config)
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
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const business = cfg.business;
  const mongo = await connectTemplateStore(cfg.mongoUri, business);
  try {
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
    const directory =
      business &&
      operatorDirectory(
        business.businessId,
        business.phoneNumberId,
        business.phones,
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
        phoneOf: async (id) =>
          registry?.get(id)?.phone ?? (await accounts?.get(id))?.phone,
      });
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
    const payments =
      cfg.payments && reply && directory
        ? paymentFlows(
            cfg,
            await mongo.openPaymentStore(),
            reply,
            hasOperator,
            {
              ...(platformAssistant ? { assistant: platformAssistant } : {}),
              ...(platformConnections
                ? { connections: platformConnections }
                : {}),
              ...(linkGoogle ? { linkGoogle } : {}),
            },
            clinicOf,
            Boolean(patientInbox),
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
          return paymentFlows(
            cfg,
            await stores.openPaymentStore(),
            reply,
            hasOperator,
            {
              assistant: await stores.openAssistantStore(),
              ...(connections ? { connections } : {}),
              ...(linkGoogle ? { linkGoogle } : {}),
            },
            clinicOf,
            Boolean(patientInbox),
          );
        })();
        flows.catch(() => tenants.delete(businessId));
        tenants.set(businessId, flows);
      }
      if (!flows) throw new Error("Payments configuration required");
      return flows;
    };
    const operation =
      payments &&
      (async (task: ChatTask, allowed: () => Promise<boolean>) => {
        const businessId = registry?.get(task.operatorId)?.businessId;
        return businessId
          ? (await tenantFlows(businessId)).operation(task, allowed)
          : payments.operation(task, allowed);
      });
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
      ...(webLogin && reply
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
