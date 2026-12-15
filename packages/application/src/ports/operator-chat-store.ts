import type { TemplateName } from "@encorto/domain";
import type { Operation } from "../operations/operation.js";

export type OperatorCommand =
  | TemplateName
  | "uso"
  | "ultima-respuesta"
  | "ayuda"
  | "salir"
  | "operacion";
export type OperatorMessage = {
  operatorId: string;
  messageKey: string;
  sentAt: string;
  command: OperatorCommand | "entrar";
  operation?: Operation;
  /** ID del mensaje en WhatsApp, solo para el indicador «escribiendo…». */
  waMessageId?: string;
  /** Teléfono de quien escribe, solo si no es una operadora fija (ADR 0017). */
  phone?: string;
};
/**
 * XML del CEP de Banxico mandado por WhatsApp: lo único que la operadora
 * todavía hace por ahí (no hay subida de CEP en /v1; ver docs/deuda.md).
 */
export function isCepDocument(
  operation: Operation | undefined,
): operation is Extract<Operation, { kind: "media" }> {
  return operation?.kind === "media" && operation.mediaType === "document";
}

export type ChatTask = {
  id: string;
  operatorId: string;
  command: OperatorCommand;
  grantId: string | null;
  operation?: Operation;
  waMessageId?: string;
};
/** Formato del ID de WhatsApp que se acepta guardar (opaco, sin datos personales). */
export const WA_MESSAGE_ID = /^wamid\.[A-Za-z0-9+/=_-]{8,300}$/;
export interface OperatorChatStore {
  enqueue(
    message: OperatorMessage & { command: OperatorCommand },
    now: Date,
  ): Promise<"queued" | "duplicate">;
  claim(now: Date): Promise<ChatTask | null>;
  authorized(task: ChatTask, now: Date): Promise<boolean>;
  signOut(task: ChatTask, now: Date): Promise<void>;
  finish(
    id: string,
    status: "done" | "denied" | "unknown",
    now: Date,
  ): Promise<void>;
  /**
   * Reserva de forma atómica la respuesta «la app
   * está en…» para este remitente. true solo si no se le contestó en los
   * últimos `windowMs` (así no hay bucles ni spam aunque escriba mucho).
   */
  reservePointer?(
    operatorId: string,
    now: Date,
    windowMs: number,
  ): Promise<boolean>;
}
