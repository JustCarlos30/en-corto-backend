import type { JobOutcome, TemplateJob, TemplateName } from "@yacayo/domain";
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
};
export type ChatTask = {
  id: string;
  operatorId: string;
  command: OperatorCommand;
  grantId: string | null;
  operation?: Operation;
};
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
}

export type ChatTemplateResult =
  | JobOutcome
  | { status: "unavailable" | "denied" };
export type ClaimChatTemplate = (
  id: string,
  at: string,
) => Promise<TemplateJob | null>;
