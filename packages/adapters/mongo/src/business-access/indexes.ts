import type { Collection } from "mongodb";
import { type LoginRequest, timeoutMS } from "./records.js";

// Índices de solicitudes de acceso: unicidad, reclamo FIFO, grants y TTL por purgeAt.
export async function ensureLoginIndexes(
  collection: Collection<LoginRequest>,
): Promise<void> {
  await Promise.all([
    collection.createIndex(
      { businessId: 1, mode: 1, messageKey: 1 },
      { unique: true, timeoutMS },
    ),
    // The request itself reserves the minute: no read-then-write race or transaction.
    collection.createIndex(
      { businessId: 1, mode: 1, operatorId: 1, minute: 1 },
      { unique: true, timeoutMS },
    ),
    ...(["linkHash", "sessionHash"] as const).map((field) =>
      collection.createIndex(
        { businessId: 1, mode: 1, [field]: 1 },
        {
          unique: true,
          partialFilterExpression: { [field]: { $type: "string" } },
          timeoutMS,
        },
      ),
    ),
    collection.createIndex(
      { businessId: 1, mode: 1, status: 1, createdAt: 1, _id: 1 },
      { timeoutMS },
    ),
    collection.createIndex(
      { businessId: 1, mode: 1, operatorId: 1, status: 1, authenticatedAt: -1 },
      { timeoutMS },
    ),
    collection.createIndex(
      { businessId: 1, mode: 1, grantId: 1 },
      {
        unique: true,
        partialFilterExpression: { grantId: { $type: "string" } },
        timeoutMS,
      },
    ),
    collection.createIndex(
      { purgeAt: 1 },
      { expireAfterSeconds: 0, timeoutMS },
    ),
  ]);
}
