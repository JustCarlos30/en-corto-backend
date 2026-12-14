// API pública del adaptador Mongo.
export { connectTemplateStore } from "./connect.js";
export { APP_RATE_RULES, type RateRule } from "./app/limiter.js";
export type { AppStores } from "./app/index.js";
export { openEventOutbox } from "./events/outbox.js";
export type { AppChatStores } from "./chat/index.js";
