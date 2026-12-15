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
export type ChatTask = {
  id: string;
  operatorId: string;
  command: OperatorCommand;
  /**
   * Contexto de conversación del asistente: en el chat de la app es
   * `app:<sesión>`. Lo que llega por WhatsApp siempre trae null.
   */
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
