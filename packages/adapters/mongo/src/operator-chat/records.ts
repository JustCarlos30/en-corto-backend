import type {
  Operation,
  OperatorCommand,
  TestMode,
} from "@encorto/application";

// Comando de chat del operador persistido y parámetros de reclamo/retención.
export type ChatRecord = {
  _id: string;
  businessId: string;
  mode: TestMode;
  messageKey: string;
  operatorId: string;
  command: OperatorCommand;
  operation?: Operation;
  waMessageId?: string;
  grantId: string | null;
  /** `app`: mensaje desde la app (chat/app-queue.ts); ausente = WhatsApp. */
  channel?: "app";
  status: "queued" | "processing" | "done" | "denied" | "unknown";
  sentAt: Date;
  createdAt: Date;
  updatedAt: Date;
  claimedAt?: Date;
  purgeAt: Date;
};

export const CLAIM_MS = 300_000;
export const RETENTION_MS = 86_400_000;
export const timeoutMS = 2_000;
export const writeOptions = {
  timeoutMS,
  writeConcern: { w: "majority" as const },
};
export const commands = new Set([
  "recordatorio",
  "confirmacion",
  "uso",
  "ultima-respuesta",
  "ayuda",
  "salir",
  "operacion",
]);
