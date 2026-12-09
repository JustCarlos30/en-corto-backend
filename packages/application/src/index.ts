import type {
  JobOutcome,
  TemplateJob,
  TemplateName,
  TestMode,
} from "@yacayo/domain";
import { templateOutcome } from "./template-execution.js";
export { enqueueTemplateTest } from "./template-execution.js";

export {
  type IncomingTestReply,
  type TestReplyStore,
  type TestReplySummary,
  recordTestReply,
} from "./test-replies.js";

export {
  type JobOutcome,
  type TemplateJob,
  type TemplateName,
  type TestMode,
  isTemplateName,
  templates,
} from "@yacayo/domain";

export const packageName = "@yacayo/application";
export * from "./payments.js";
export * from "./operations.js";

export {
  processNextOperatorCommand,
  type OperatorCommand,
  type OperatorMessage,
  type ChatTask,
  type OperatorChatStore,
  type ChatTemplateResult,
  type ClaimChatTemplate,
} from "./operator-chat.js";

export interface TemplateStore {
  insert(job: TemplateJob): Promise<void>;
  get(id: string): Promise<TemplateJob | null>;
  /** Atomically move one queued job of this mode to processing; never reclaim it. */
  claim(mode: TestMode, at: string): Promise<TemplateJob | null>;
  /** Persist an outcome without requeueing, including after a persistence error. */
  finish(id: string, outcome: JobOutcome, at: string): Promise<void>;
}

export interface TemplateSender {
  /** The adapter owns the single configured destination. */
  send(
    template: TemplateName,
  ): Promise<
    | { status: "accepted"; providerMessageId: string }
    | { status: "failed" | "unknown" }
  >;
}

export async function processNextTemplate(
  store: TemplateStore,
  mode: TestMode,
  sender: TemplateSender | null,
  now: () => string,
): Promise<boolean> {
  if (mode === "live" && sender === null) {
    throw new Error("El modo live requiere un sender configurado.");
  }

  const job = await store.claim(mode, now());
  if (job === null) return false;

  const outcome = await templateOutcome(job.template, mode, sender);
  await store.finish(job.id, outcome, now());
  return true;
}

export {
  type BusinessAuthStore,
  type BusinessUsage,
  BUSINESS_SESSION_MS,
  LOGIN_LINK_MS,
} from "./business-access.js";
