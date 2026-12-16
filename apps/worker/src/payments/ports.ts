import type { createProposalInterpreter } from "@encorto/adapter-llm";
import type {
  AccountStore,
  AssistantStore,
  BusinessFactsReader,
  Charge,
  ChargeRequestWorker,
  ChatHistoryStore,
  DemoBudget,
  DepositHabit,
  Operation,
  PatientSender,
  PatientWindow,
  PaymentEvents,
  PaymentGateway,
  PaymentStore,
  PlanStep,
  SoulReader,
  UnconfirmedAlertHours,
  YaCayoTemplate,
} from "@encorto/application";
import type { ConnectionFlows } from "../connections.js";

// Entrada que el chat delega a interpretación (solo se procesa el texto).
export type InterpretInput = Extract<Operation, { kind: "proposal" | "media" }>;

// Puertos que main.ts construye a partir de adapters e inyecta en los flujos.
export interface PaymentPorts {
  store: PaymentStore;
  gateway: PaymentGateway;
  simulated: boolean;
  reminderTemplate: string;
  llm: ReturnType<typeof createProposalInterpreter> | undefined;
  // Línea de log sin datos personales, una por `key` y por minuto.
  log?: (key: string, line: string) => void;
  // Envía la plantilla de recordatorio real; false si no es posible.
  sendReminder: (phone: string) => Promise<boolean>;
  hasOperator: (id: string) => boolean;
  now: () => Date;
  /** BANK_ROUTING=required: false mientras la CLABE de la operadora no esté activa. */
  canCharge?: (operatorId: string) => Promise<boolean>;
  // Asistente multiacción (ADR 0014); sin él, Proponer arma un solo borrador.
  assistant?: AssistantStore;
  // Conexiones OAuth de solo lectura (ADR 0015).
  connections?: ConnectionFlows;
  // Outbox de eventos de la app del consultorio (DECISIONS.md, D4 y D7).
  events?: PaymentEvents;
  // «¡Ya cayó!» por plantilla aprobada (aviso opcional, además del push).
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
  // Ventana de 24 h de WhatsApp con los pacientes de este consultorio
  // (último mensaje entrante en `patient_inbox`). La revisa todo lo que sale
  // al paciente sin plantilla aprobada (D20): invitación, recordatorios,
  // comprobante, avisos de cambio y pasos `Mensaje`.
  patientWindow?: PatientWindow;
  // Alma del equipo (D18): el asistente la lee en cada turno como preferencia
  // de la operadora. Solo lectura; ningún ejecutor la recibe.
  soul?: SoulReader;
  // Precio, anticipo y tipo del negocio (perfil del alta). Solo cuentas
  // propias; las fijas no tienen perfil.
  business?: BusinessFactsReader;
  /** Anticipo habitual de la cuenta tras un `Recuerda Anticipo | …` (D27). */
  setDeposit?: (habit: DepositHabit, operatorId: string) => Promise<string>;
  /** Aviso de citas sin confirmar tras un `Recuerda Citas sin confirmar | …` (D30). */
  setUnconfirmedAlert?: (
    hours: UnconfirmedAlertHours,
    operatorId: string,
  ) => Promise<string>;
  /**
   * D30: cuentas (ajuste y oferta única del aviso de citas sin confirmar).
   * Sin esto (sin cuentas propias) no hay avisos.
   */
  alertAccounts?: Pick<AccountStore, "get" | "claimUnconfirmedOffer">;
  /** D30: historial del chat de la app, para los mensajes del equipo. */
  chat?: Pick<ChatHistoryStore, "append">;
  /**
   * D36: tope de gasto de la demo por cuenta (modelo y plantillas). Sin esto
   * (DEMO_BUDGET_USD sin definir) no hay tope.
   */
  demoBudget?: DemoBudget;
  // Flujo de cita: el paciente aparta, elige monto y forma de pago.
  patients?: {
    send: PatientSender;
    clinic: (charge: Charge) => Promise<string>;
  };
}
