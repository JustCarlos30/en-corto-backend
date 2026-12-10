import type { ChatTask } from "../ports/operator-chat-store.js";
import type { PaymentGateway } from "../ports/payment-gateway.js";
import type { PaymentStore } from "../ports/payment-store.js";
import type {
  AssistantOperation,
  ConnectionOperation,
  Operation,
} from "./operation.js";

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
};
