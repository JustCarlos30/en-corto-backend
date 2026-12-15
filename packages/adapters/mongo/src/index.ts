// API pública del adaptador Mongo.

export type { AppStores } from "./app/index.js";
export { APP_RATE_RULES, type RateRule } from "./app/limiter.js";
export type { AppChatStores } from "./chat/index.js";
export { connectTemplateStore } from "./connect.js";
export { openEventOutbox } from "./events/outbox.js";
export { openPatientWindow } from "./patient-inbox.js";
export { storeFailure } from "./store-failure.js";
