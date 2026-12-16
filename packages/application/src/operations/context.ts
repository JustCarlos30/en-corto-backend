import type { Charge } from "@encorto/domain";
import type { ChatTask } from "../ports/operator-chat-store.js";
import type { PaymentGateway } from "../ports/payment-gateway.js";
import type { PaymentStore } from "../ports/payment-store.js";
import type {
  AssistantOperation,
  ConnectionOperation,
  Operation,
} from "./operation.js";

/**
 * Cómo saldrá un recordatorio de pago programado: plantilla aprobada, mensaje
 * libre si el paciente escribió en las 24 h previas al envío, o de ninguna
 * forma (sin plantilla y sin mensajes a pacientes activados).
 */
export type ReminderDelivery = "template" | "window" | "none";

/** Dependencias que recibe executeOperation y comparten los handlers. */
export type OperationContext = {
  operation: Operation;
  task: ChatTask;
  store: PaymentStore;
  gateway: PaymentGateway;
  allowed: () => Promise<boolean>;
  now: () => Date;
  simulated: boolean;
  interpret?: (
    operation: Extract<Operation, { kind: "proposal" | "media" }>,
    task: ChatTask,
  ) => Promise<string>;
  /** Planes aprobables y memoria (ADR 0014); sin él, esos comandos se rechazan. */
  assistant?: (operation: AssistantOperation) => Promise<string>;
  /** Conexiones (ADR 0015 y 0018): Conectar, Desconectar, Conexiones y Evento. */
  connections?: (operation: ConnectionOperation) => Promise<string>;
  /**
   * Flujo de cita: al aprobar, el paciente recibe la invitación a apartar y él
   * elige monto y forma de pago. Sin él, Aprobar manda el push directo.
   */
  offer?: (charge: Charge) => Promise<boolean | { reason: string }>;
  /** Sin él, `Recordar` no agrega nota (simulación y pruebas). */
  reminderDelivery?: ReminderDelivery;
  /**
   * ¿Esta operadora ya puede cobrar? false solo con BANK_ROUTING=required y su
   * CLABE aún no activa en pey. Sin él, siempre puede.
   */
  canCharge?: (operatorId: string) => Promise<boolean>;
};
