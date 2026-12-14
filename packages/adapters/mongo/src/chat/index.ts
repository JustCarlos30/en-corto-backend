import type {
  AppChatQueue,
  ChatHistoryStore,
  ChatPlanInfo,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";
import { openAppChatQueue } from "./app-queue.js";
import { openChatHistoryStore } from "./history.js";
import { chatPlanInfo } from "./plan-info.js";

export type AppChatStores = {
  history: ChatHistoryStore;
  queue: AppChatQueue;
  planInfo: ChatPlanInfo;
};

// Chat de la app (DECISIONS.md, D6). La cola vive en el ámbito de la
// plataforma; historial y planes se filtran por el consultorio de cada
// mensaje.
export async function openAppChat(
  db: Db,
  platform: { businessId: string; mode: TestMode },
): Promise<AppChatStores> {
  const [history, queue] = await Promise.all([
    openChatHistoryStore(db, platform.mode),
    openAppChatQueue(db, platform.businessId, platform.mode),
  ]);
  return { history, queue, planInfo: chatPlanInfo(db, platform.mode) };
}
