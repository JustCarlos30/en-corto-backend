import type { Collection } from "mongodb";
import { type ChatRecord, timeoutMS } from "./records.js";

// Índices de comandos: unicidad por mensaje, reclamo FIFO y TTL por purgeAt.
export async function ensureChatIndexes(
  collection: Collection<ChatRecord>,
): Promise<void> {
  await Promise.all([
    collection.createIndex(
      { businessId: 1, mode: 1, messageKey: 1 },
      { unique: true, timeoutMS },
    ),
    collection.createIndex(
      { businessId: 1, mode: 1, status: 1, createdAt: 1, _id: 1 },
      { timeoutMS },
    ),
    collection.createIndex(
      { purgeAt: 1 },
      { expireAfterSeconds: 0, timeoutMS },
    ),
  ]);
}
