import type { createCepVerifier } from "@encorto/adapter-cep";
import type { createMediaDownloader } from "@encorto/adapter-kapso";
import type { createProposalInterpreter } from "@encorto/adapter-llm";
import type {
  AssistantStore,
  Charge,
  ChargeRequestWorker,
  ChatTask,
  Operation,
  PatientSender,
  PatientWindow,
  PaymentEvents,
  PaymentGateway,
  PaymentStore,
  PlanStep,
  SoulReader,
  YaCayoTemplate,
} from "@encorto/application";
import type { readWorkerConfig } from "@encorto/config";
import type { ConnectionFlows } from "../connections.js";

type PaymentsConfig = NonNullable<
  ReturnType<typeof readWorkerConfig>["payments"]
>;

// Datos bancarios del receptor para validar CEP; ausente si no se configuró.
export type CepSettings = PaymentsConfig["cep"];

// Entrada que el chat delega a interpretación (texto libre o archivo).
export type InterpretInput = Extract<Operation, { kind: "proposal" | "media" }>;

// Puertos que main.ts construye a partir de adapters e inyecta en los flujos.
export interface PaymentPorts {
  store: PaymentStore;
  gateway: PaymentGateway;
  simulated: boolean;
  reminderTemplate: string;
  cep: CepSettings;
  llm: ReturnType<typeof createProposalInterpreter> | undefined;
  download: ReturnType<typeof createMediaDownloader>;
  verifyCep: ReturnType<typeof createCepVerifier>;
  // Envía la plantilla de recordatorio real; false si no es posible.
  sendReminder: (phone: string) => Promise<boolean>;
  notify: (operatorId: string, id: string, text: string) => Promise<void>;
  hasOperator: (id: string) => boolean;
  now: () => Date;
  // Asistente multiacción (ADR 0014); sin él, Proponer arma un solo borrador.
  assistant?: AssistantStore;
  // Conexiones OAuth de solo lectura (ADR 0015).
  connections?: ConnectionFlows;
  // «Vincular Google» pedido en lenguaje natural (ADR 0020).
  linkGoogle?: (task: ChatTask) => Promise<string>;
  // Outbox de eventos de la app del consultorio (DECISIONS.md, D4 y D7).
  events?: PaymentEvents;
  // «¡Ya cayó!» por plantilla aprobada cuando no hay sesión de WhatsApp.
  yaCayoTemplate?: YaCayoTemplate;
  // Tras ejecutar un plan aprobado desde la app: publicar `charge.updated`
  // de los cobros tocados (outbox, API v1). Opcional.
  chargeUpdated?: (
    steps: readonly PlanStep[],
    taskId?: string,
  ) => Promise<void>;
  // Pedidos de la app sobre cobros (cancelar) que el api encola y el worker
  // ejecuta: el api nunca escribe `payment_charges` (API v1). Opcional.
  chargeRequests?: ChargeRequestWorker;
  // OPERATOR_WHATSAPP=pointer: nada de texto libre a la operadora por
  // WhatsApp; los avisos van a la app (outbox) y «¡Ya cayó!» por push y, si
  // hay, por plantilla. Sin esto, como siempre.
  pointer?: boolean;
  // Ventana de 24 h de WhatsApp con los pacientes de este consultorio
  // (último mensaje entrante en `patient_inbox`). La revisan los pasos
  // `Mensaje` y el aviso al paciente cuando la operadora mueve una cita.
  patientWindow?: PatientWindow;
  // Alma del equipo (D18): el asistente la lee en cada turno como preferencia
  // de la operadora. Solo lectura; ningún ejecutor la recibe.
  soul?: SoulReader;
  // Flujo de cita: el paciente aparta, elige monto y forma de pago.
  patients?: {
    send: PatientSender;
    clinic: (charge: Charge) => Promise<string>;
  };
}
