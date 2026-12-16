export const packageName = "@encorto/application";

// Dominio reexportado por compatibilidad con adapters y apps.
export {
  APP_ACCESS_MS,
  APP_EVENT_TYPES,
  APP_REFRESH_MS,
  type AppEvent,
  type AppEventData,
  type AppEventType,
  type AppPrincipal,
  type AppSession,
  type AppSessionScope,
  type Attendance,
  CALENDAR_EVENT_ATTEMPTS,
  CALENDAR_EVENT_RETRY_MS,
  CHAT_AGENTS,
  CHAT_CLIENT_ID_MAX,
  CHAT_RETENTION_DAYS,
  CHAT_TEXT_MAX,
  type Charge,
  type ChargeCalendarEvent,
  type ChatAgent,
  type ChatChannel,
  type ChatMessage,
  type ChatRole,
  type ChatStatus,
  DAY_TALLY_EXCLUDED,
  type DayTally,
  DEFAULT_NOTIFICATION_PREFERENCES,
  type Device,
  type DevicePlatform,
  dayTallyCounts,
  formatPesos,
  isAppEventType,
  isTemplateName,
  type JobOutcome,
  mexicoDay,
  moneyMinor,
  type NotificationPreferences,
  OTP_LENGTH,
  OTP_MAX_ATTEMPTS,
  OTP_MS,
  OTP_RESEND_MS,
  PATIENT_ALERT_KINDS,
  type Patient,
  type PatientAlertKind,
  type PaymentEvent,
  type PaymentStatus,
  type PaymentTransaction,
  paymentMatches,
  type TemplateJob,
  type TemplateName,
  type TestMode,
  templates,
  validAppToken,
  validChatText,
  validExpoPushToken,
  validOtpCode,
} from "@encorto/domain";
export {
  MAX_DEPOSIT_PERCENT,
  percentDeposit,
  validDepositPercent,
} from "./operations/deposit.js";
// Operaciones de pagos por chat.
export { executeOperation } from "./operations/execute.js";
export {
  chargeNewDraftId,
  describeDraft,
  prepareDrafts,
} from "./operations/handlers/drafts.js";
export { operationsHelp } from "./operations/help.js";
export { memoryProblem } from "./operations/memory.js";
export {
  type AssistantOperation,
  type ConnectionOperation,
  MAX_DRAFTS,
  MAX_MESSAGE_CHARS,
  MAX_MESSAGE_STEPS,
  MAX_PLAN_STEPS,
  type Operation,
} from "./operations/operation.js";
export { parseOperation } from "./operations/parse.js";
export type {
  AccountProfileWriter,
  BankRetryWriter,
} from "./ports/account-profile.js";
export type {
  Account,
  AccountBank,
  AccountProfile,
  AccountSettings,
  AccountStatus,
  AccountStore,
  BankStatus,
  PatientChannel,
  ProspectGate,
  UnconfirmedAlertHours,
} from "./ports/account-store.js";
export {
  NEW_PROSPECTS_DAILY,
  PROSPECT_DAILY_MESSAGES,
} from "./ports/account-store.js";
export {
  type AppChatQueue,
  type AppChatTask,
  appChatTaskId,
} from "./ports/app-chat-queue.js";
// API v1 para la app y el dashboard (docs/api/DECISIONS.md).
export type {
  AppSessionAccess,
  AppSessionStore,
  OpenAppSession,
  RotateResult,
} from "./ports/app-session-store.js";
// Asistente multiacción (ADR 0014).
export type {
  AssistantPlan,
  AssistantStore,
  ChatTurn,
  MemoryFact,
  PlanExecution,
  PlanListFilter,
  PlanMissing,
  PlanRecord,
  PlanSource,
  PlanStatus,
  PlanStep,
  PlanStepResult,
} from "./ports/assistant-store.js";
export {
  CONVERSATION_MS,
  CONVERSATION_TURNS,
  TURN_CHARS,
} from "./ports/assistant-store.js";
export type {
  BankClaim,
  BankCodiStatus,
  BankLookupResult,
  BankRegisterResult,
  BankRegistrar,
  BankRegistration,
  BankRegistrationStore,
} from "./ports/bank-registration.js";
// Puertos.
export type { BusinessAuthStore } from "./ports/business-auth-store.js";
// API v1: planes, cobros y agenda de la app y el dashboard.
export type {
  ChargeRequest,
  ChargeRequestQueue,
  ChargeRequestResult,
  ChargeRequestWorker,
} from "./ports/charge-requests.js";
export {
  type ChatHistoryStore,
  InvalidChatCursor,
} from "./ports/chat-history-store.js";
// Conexiones OAuth de solo lectura (ADR 0015).
export {
  APP_CONNECT_RETURNS,
  type AppConnectReturn,
  CONNECTION_LINK_MS,
  CONNECTION_PROVIDERS,
  type ConnectionCloseQueue,
  type ConnectionProvider,
  type ConnectionReturnStore,
  type ConnectionStatus,
  type ConnectionStore,
  type ConnectionSummary,
  isAppConnectReturn,
  providerLabel,
  type Sealed,
  type SealedCode,
  type StoredConnection,
  type TokenCipher,
} from "./ports/connection-store.js";
export type {
  DeviceStore,
  PushMessage,
  PushSender,
  PushTicket,
} from "./ports/device-store.js";
export type { EventOutbox, NewAppEvent } from "./ports/event-outbox.js";
export type {
  CalendarEvent,
  CalendarPlacement,
  CalendarWriter,
  McpCaller,
  McpEventTool,
  McpReadTool,
  McpServerSpec,
  McpToolResult,
} from "./ports/mcp.js";
export type {
  ConnectedSkill,
  OAuthProvider,
} from "./ports/oauth-provider.js";
export type {
  ChatTask,
  OperatorChatStore,
  OperatorCommand,
  OperatorMessage,
} from "./ports/operator-chat-store.js";
export { WA_MESSAGE_ID } from "./ports/operator-chat-store.js";
export type {
  OtpCheck,
  OtpRequest,
  OtpStore,
} from "./ports/otp-store.js";
// API v1: pacientes, pagos verificados y perfil (app y dashboard).
export type {
  DirectoryPatient,
  PatientDirectory,
  PatientPage,
  PaymentHistory,
  VerifiedPayment,
} from "./ports/patient-directory.js";
export type {
  PatientButton,
  PatientInbox,
  PatientInboxMessage,
  PatientInput,
  PatientMessage,
  PatientReadReceipt,
  PatientSender,
  PatientTemplate,
} from "./ports/patient-sender.js";
export type { PatientWindow } from "./ports/patient-window.js";
export type {
  CreationResult,
  PaymentGateway,
  QrResult,
} from "./ports/payment-gateway.js";
export type {
  ChargeListOptions,
  FlowChange,
  PaymentStore,
} from "./ports/payment-store.js";
export type {
  Planner,
  PlannerRequest,
  PlannerResult,
  SkillSpec,
} from "./ports/planner.js";
// Alma del equipo (D18).
export type {
  Soul,
  SoulInput,
  SoulReader,
  SoulStore,
  SoulTreatment,
  SoulVoice,
  StoredSoul,
} from "./ports/soul-store.js";
export type { TemplateSender } from "./ports/template-sender.js";
export type { TemplateStore } from "./ports/template-store.js";
export type {
  IncomingTestReply,
  TestReplyStore,
  TestReplySummary,
} from "./ports/test-reply-store.js";
// Entrar a la web con Google (ADR 0020).
export {
  GOOGLE_EXCHANGE_MS,
  type GoogleLoginClient,
  type GoogleLoginProvider,
  type GoogleLoginScope,
  WEB_LINK_MS,
  type WebIdentityStatus,
  type WebLoginStore,
} from "./ports/web-login.js";
// Fakes en memoria de los puertos v1, solo para pruebas.
export {
  memoryAppChatQueue,
  memoryAppSessions,
  memoryAssistantStore,
  memoryChargeRequests,
  memoryChatHistory,
  memoryConnectionStore,
  memoryEventOutbox,
  memoryPayments,
} from "./testing/memory.js";
export { memoryDevices, memoryOtp } from "./testing/memory-auth.js";
export { memorySoulStore } from "./testing/memory-soul.js";
export {
  clabeCheckDigit,
  confirmSignup,
  DEPOSIT_BOTH_MESSAGE,
  DEPOSIT_PERCENT_MESSAGE,
  newBusinessId,
  parseSignup,
  validClabe,
} from "./use-cases/accounts.js";
export {
  calendarDay,
  describeCalendarDay,
  parseCalendarEvents,
  patientsInTitle,
} from "./use-cases/agenda-merge.js";
// Entrar, alta y push desde la app (API v1, D1-D3 y D5).
export {
  type AppIdentity,
  appTokenDigest,
  exchangeGoogleCode,
  type GoogleExchangeDeps,
  type IdentityDeps,
  identifyAppPhone,
  maskPhone,
  newAppToken,
  newOtpCode,
  otpDigest,
  type PasswordLoginDeps,
  passwordLogin,
  type RequestOtpDeps,
  type RequestOtpResult,
  refreshAppSession,
  requestAppOtp,
  revokeAppSession,
  type TestLoginUser,
  type TokenPair,
  type VerifyOtpDeps,
  type VerifyOtpResult,
  validOtpSecret,
  verifyAppOtp,
} from "./use-cases/app-auth.js";
export {
  type AppCharge,
  appAgenda,
  CANCELLABLE_STATUSES,
  type CancelResult,
  cancelAppCharge,
  cancelBlocked,
  cancelledText,
  decodeChargeCursor,
  encodeChargeCursor,
  isPaymentStatus,
  listAppCharges,
  PAYMENT_STATUSES,
  type PatientIds,
  runChargeRequests,
  toAppCharge,
  toAppCharges,
  validDay,
} from "./use-cases/app-charges.js";
export {
  type AppChatDenial,
  type ChatOperation,
  type ChatPlanInfo,
  chatMessageWire,
  processNextAppChatMessage,
  sendAppChatMessage,
} from "./use-cases/app-chat.js";
// Conectar con bearer desde la app y el dashboard (DECISIONS.md, D8).
export {
  APP_CONNECT_RETURN_MS,
  type AppReturnResult,
  captureAppReturn,
  completeFromApp,
  connectFromApp,
  openCode,
  sealCode,
} from "./use-cases/app-connections.js";
export {
  appDevice,
  parseNotificationPatch,
  registerAppDevice,
} from "./use-cases/app-devices.js";
export {
  APP_PATIENT_CHARGES,
  appPatient,
  appPatientDetail,
  importAppPatients,
  isPatientId,
  listAppPatients,
} from "./use-cases/app-patients.js";
export {
  listVerifiedPayments,
  paymentCursor,
  readPaymentCursor,
} from "./use-cases/app-payments.js";
export {
  type AppPlan,
  type AppPlanChargeState,
  type AppPlanStatus,
  type AppPlanStep,
  appPlanStatus,
  approveAppPlan,
  chargeStateOf,
  type DecisionResult,
  decodePlanCursor,
  encodePlanCursor,
  getAppPlan,
  listAppPlans,
  type ProposeResult,
  planCharges,
  planClaimable,
  planStatus,
  proposeAppPlan,
  publishExpiredPlans,
  publishLatestPlanUpdated,
  publishPlanUpdated,
  rejectAppPlan,
  runQueuedPlan,
  toAppPlan,
} from "./use-cases/app-plans.js";
export {
  type AppProfileStore,
  appBank,
  appMe,
  maskClabe,
  patchProfile,
  retryBankRegistration,
  updateAppProfile,
} from "./use-cases/app-profile.js";
export {
  type AppProfile,
  appProfile,
  confirmAppSignup,
  saveSignupDraft,
  signupDraft,
} from "./use-cases/app-signup.js";
export {
  executeAssistantOperation,
  runPlanSteps,
} from "./use-cases/assistant-commands.js";
export {
  ASSISTANT_PERSONA,
  ASSISTANT_SKILLS,
  type AssistantDeps,
  runSkill,
} from "./use-cases/assistant-skills.js";
export {
  BANK_CLAIM_LEASE_MS,
  BANK_POLL_DEADLINE_MS,
  BANK_REGISTER_MAX_ATTEMPTS,
  createManualBankRegistrar,
  pollDelay,
  processNextBankRegistration,
  receivingBankAccount,
  retryDelay,
} from "./use-cases/bank-registration.js";
export {
  type BusinessFacts,
  type BusinessFactsReader,
  businessFactsOf,
  businessForPrompt,
  type DepositHabit,
  defaultDeposit,
  depositHabit,
  hasDeposit,
  isHealthBusiness,
  noDepositHint,
  saveDepositHabit,
} from "./use-cases/business-facts.js";
export {
  CLABE_TAKEN_MESSAGE,
  clabeSha256,
  clabeVerdict,
  type PlatformClabe,
  platformBank,
} from "./use-cases/clabe-owner.js";
export { UNCERTAIN_GRACE_MS } from "./use-cases/codi-uncertain.js";
export {
  CALENDAR_PAST_MS,
  CALENDAR_RECENT_MS,
  type ConfirmedCalendar,
  type ConfirmedCalendarDeps,
  calendarClaimable,
  calendarConfirmedText,
  calendarEvent,
  calendarRecent,
  calendarTag,
  calendarTitle,
  placeMovedEvent,
  syncConfirmedEvents,
} from "./use-cases/confirmed-calendar.js";
export {
  accessToken,
  CONNECT_FROM_SETTINGS,
  type ConnectionTenant,
  connectionAad,
  describeConnections,
  disconnect,
  finishConnection,
  hashSecret,
  isLinkSecret,
} from "./use-cases/connections.js";
export {
  appText,
  isPlanPrompt,
  recordConversation,
  TYPE_ANSWER,
} from "./use-cases/conversation.js";
export {
  createPushDelivery,
  PATIENT_ALERT_PUSH,
  type PushData,
  type PushDeliveryDeps,
  pushContent,
  RECEIPT_DELAY_MS,
  unconfirmedPushBody,
} from "./use-cases/deliver-push.js";
export {
  createDemoBudget,
  DEMO_LIMIT_REASON,
  DEMO_LIMIT_REPLY,
  type DemoBudget,
  type DemoBudgetConfig,
  type DemoPrices,
  type DemoStatus,
  demoStatus,
  type LlmBudget,
  type LlmUsage,
  llmCostMicros,
  type TemplateBudget,
  templateAllowed,
  templateSpent,
  usdToMicros,
} from "./use-cases/demo-budget.js";
// Casos de uso.
export { enqueueTemplateTest } from "./use-cases/enqueue-template-test.js";
export {
  createEventFanout,
  EVENT_GAP_MS,
  type EventFanout,
  type EventSubscriber,
  eventCursor,
} from "./use-cases/event-fanout.js";
export {
  errorTag,
  rateLimitedLog,
} from "./use-cases/log-line.js";
export {
  MCP_RESULT_MAX,
  mcpCalendarWriter,
  mcpSkills,
} from "./use-cases/mcp-skills.js";
export {
  operatorPointer,
  POINTER_WINDOW_MS,
  strangerPointer,
} from "./use-cases/operator-chat-replies.js";
export {
  moveByOperator,
  OPERATOR_MOVE_STATUSES,
  type OperatorMoveDeps,
  operatorMoveProblem,
  stepAfterOperatorMove,
} from "./use-cases/operator-move.js";
export {
  createOperatorRegistry,
  type OperatorEntry,
  type OperatorRegistry,
} from "./use-cases/operator-registry.js";
export {
  attendanceConfirmed,
  cancelPaidSiblings,
  PAID_CONFIRMS_MS,
  paidInReminderWindow,
  sameAppointment,
  sameAppointmentCharges,
} from "./use-cases/paid-appointment.js";
export {
  canonicalWhatsAppPhone,
  normalizePhone,
  PANEL_IMPORT_LIMIT,
  type PanelStore,
  panelPatient,
} from "./use-cases/panel.js";
export {
  forgetPanelFact,
  isPanelProvider,
  listPanelMemory,
  PANEL_PROVIDERS,
  type PanelConnection,
  type PanelConnectionState,
  type PanelFact,
  type PanelMemoryStore,
  panelConnections,
  processPanelDisconnects,
  requestPanelDisconnect,
} from "./use-cases/panel-connections.js";
export {
  appointmentPast,
  appointmentWhen,
  PAST_TOLERANCE_MS,
  pastAppointmentText,
  pastQuestion,
} from "./use-cases/past-appointment.js";
export {
  OPEN_WINDOW_HINT,
  type PatientDelivery,
  type PatientPurpose,
  patientChannel,
  pendingOfferText,
  skippedLogLine,
  unreachableText,
  WINDOW_CLOSED_FREE_ONLY_REASON,
  WINDOW_CLOSED_REASON,
  WINDOW_CLOSED_TODAY_ONLY_REASON,
  windowRemaining,
} from "./use-cases/patient-channel.js";
export {
  appointmentDay,
  businessTime,
  CODI_EXPIRED_GRACE_MS,
  CODI_NUDGE_AFTER_MS,
  CODI_WARN_BEFORE_MS,
  claimsPaid,
  codiExpiredPrompt,
  codiWarning,
  decide,
  deliverCodiNotices,
  deliverPendingOffers,
  freeSlots,
  handlePatientMessage,
  MAX_CODI_RETRIES,
  MOVE_STALE_MS,
  moveAppointment,
  movedMessage,
  offerToPatient,
  PAID_CLAIM_TEXT,
  PATIENT_BUTTON_ID,
  PATIENT_BUTTONS,
  type PatientFlowDeps,
  type PatientUnreachable,
  paidClaimReply,
  patientWhen,
  promptFor,
  releaseStaleMoves,
  sendConfirmation,
  sendPaymentReminder,
  sendReceipt,
  stepBeforeMove,
} from "./use-cases/patient-flow.js";
export {
  messageRecipient,
  type PatientMessageDeps,
  sendPatientMessage,
} from "./use-cases/patient-message.js";
export {
  markInboundRead,
  markReadAndTyping,
} from "./use-cases/patient-read.js";
export {
  deliverPaymentNotices,
  type PaymentEvents,
  publishChargeUpdate,
  type YaCayoTemplate,
  yaCayoChatText,
  yaCayoTally,
} from "./use-cases/payment-notices.js";
export {
  buildPlanSteps,
  PLAN_MS,
  type PlanBuildDeps,
  type PlanDraft,
  patientSummary,
  planFromMessage,
  planIdFor,
} from "./use-cases/plan-from-message.js";
export { processNextOperatorCommand } from "./use-cases/process-next-operator-command.js";
export { processNextTemplate } from "./use-cases/process-next-template.js";
export { reconcilePayment } from "./use-cases/reconcile-payment.js";
export { recordTestReply } from "./use-cases/record-test-reply.js";
export {
  cancelReplacedCharges,
  replacedPlanChain,
  retirableCharge,
} from "./use-cases/replaced-plan.js";
export { runPaymentMaintenance } from "./use-cases/run-payment-maintenance.js";
export {
  DEFAULT_SOUL,
  getSoul,
  loadSoul,
  MAX_SOUL_INTRODUCTION,
  MAX_SOUL_RULES,
  parseSoulInput,
  SOUL_GUIDE,
  SOUL_TREATMENTS,
  SOUL_VOICES,
  saveSoul,
  soulForPrompt,
  soulWire,
} from "./use-cases/soul.js";
// Entrar con correo: solo usuarios de prueba (TEST_LOGIN_USERS, D23).
export {
  hashTestPassword,
  normalizeTestEmail,
  parseScryptHash,
  passwordAccountId,
  type ScryptHash,
  TEST_PASSWORD_MAX,
  TEST_PASSWORD_MIN,
  TEST_SCRYPT_DEFAULTS,
  validTestEmail,
  validTestPassword,
  verifyTestPassword,
} from "./use-cases/test-login.js";
export {
  deliverUnconfirmedAlerts,
  isUnconfirmedHours,
  offerDeliveredAt,
  offerIsFresh,
  readHours,
  remindedToday,
  saveUnconfirmedHabit,
  UNCONFIRMED_CHOICES,
  UNCONFIRMED_CHOICES_REMINDED,
  UNCONFIRMED_DEFAULT_HOURS,
  UNCONFIRMED_HOURS_MESSAGE,
  UNCONFIRMED_OFFER_GRACE_MS,
  UNCONFIRMED_OFFER_TEXT,
  type UnconfirmedAlertDeps,
  unconfirmedChatText,
  unconfirmedFact,
  unconfirmedHabit,
  unconfirmedReminder,
} from "./use-cases/unconfirmed-alerts.js";
export {
  parseUnconfirmedIntent,
  type UnconfirmedIntent,
  type UnconfirmedReplyDeps,
  unconfirmedQuickReply,
} from "./use-cases/unconfirmed-reply.js";
export {
  type CompleteGoogleLoginDeps,
  clientChallengeOf,
  completeGoogleLogin,
  exchangeCodeDigest,
  GOOGLE_ISSUERS,
  type GoogleLoginResult,
  googleAccountId,
  googleIdentity,
  googleOperatorId,
  maskEmail,
  startGoogleLogin,
  validClientChallenge,
  validClientVerifier,
  validExchangeCode,
} from "./use-cases/web-login.js";
