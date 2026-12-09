export const packageName = "@yacayo/application";

// Dominio reexportado por compatibilidad con adapters y apps.
export {
  type Attendance,
  type Charge,
  type JobOutcome,
  type Patient,
  type PaymentEvent,
  type PaymentStatus,
  type PaymentTransaction,
  type TemplateJob,
  type TemplateName,
  type TestMode,
  BUSINESS_SESSION_MS,
  LOGIN_LINK_MS,
  isTemplateName,
  moneyMinor,
  paymentMatches,
  templates,
} from "@yacayo/domain";

// Puertos.
export type {
  BusinessAuthStore,
  BusinessUsage,
} from "./ports/business-auth-store.js";
export type {
  ChatTask,
  ChatTemplateResult,
  ClaimChatTemplate,
  OperatorChatStore,
  OperatorCommand,
  OperatorMessage,
} from "./ports/operator-chat-store.js";
export type { PaymentGateway } from "./ports/payment-gateway.js";
export type { PaymentStore } from "./ports/payment-store.js";
export type { TemplateSender } from "./ports/template-sender.js";
export type { TemplateStore } from "./ports/template-store.js";
export type {
  IncomingTestReply,
  TestReplyStore,
  TestReplySummary,
} from "./ports/test-reply-store.js";

// Casos de uso.
export { enqueueTemplateTest } from "./use-cases/enqueue-template-test.js";
export { processNextOperatorCommand } from "./use-cases/process-next-operator-command.js";
export { processNextTemplate } from "./use-cases/process-next-template.js";
export { reconcilePayment } from "./use-cases/reconcile-payment.js";
export { recordTestReply } from "./use-cases/record-test-reply.js";
export { runPaymentMaintenance } from "./use-cases/run-payment-maintenance.js";

// Operaciones de pagos por chat.
export { executeOperation } from "./operations/execute.js";
export { operationsHelp } from "./operations/help.js";
export { MAX_DRAFTS, type Operation } from "./operations/operation.js";
export { parseOperation } from "./operations/parse.js";
