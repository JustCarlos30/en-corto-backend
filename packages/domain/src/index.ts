export const packageName = "@encorto/domain";

export {
  type JobOutcome,
  type TemplateJob,
  type TemplateName,
  type TestMode,
  isTemplateName,
  templates,
} from "./templates.js";
export { BUSINESS_SESSION_MS, LOGIN_LINK_MS } from "./access.js";
export { validDay, validInstant } from "./time.js";
export type {
  Attendance,
  Charge,
  FlowStep,
  Patient,
  PatientFlow,
  PaymentStatus,
} from "./payments/charge.js";
export type { PaymentEvent, PaymentTransaction } from "./payments/event.js";
export { formatPesos, moneyMinor } from "./payments/money.js";
export { paymentMatches } from "./payments/match.js";
export * from "./app/index.js";
