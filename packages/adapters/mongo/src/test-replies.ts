import type {
  TestMode,
  TestReplyStore,
  TestReplySummary,
} from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";

type StoredReply = Omit<
  Parameters<TestReplyStore["record"]>[0],
  "sentAt" | "receivedAt"
> & {
  sentAt: Date | string;
  receivedAt: Date | string;
  businessId?: string;
  mode?: TestMode;
};

const timeoutMS = 2_000;

export async function openTestReplyStore(
  db: Db,
  tenant?: { businessId: string; mode: TestMode },
): Promise<TestReplyStore> {
  const sealed = tenant
    ? { businessId: tenant.businessId, mode: tenant.mode }
    : undefined;
  const scopeFilter = sealed ?? { businessId: { $exists: false } };
  const prefix = sealed ? { businessId: 1 as const, mode: 1 as const } : {};
  const collection = db.collection<StoredReply>(
    sealed ? "tenant_test_replies" : "test_replies",
  );
  await Promise.all([
    collection.createIndex(
      { ...prefix, scope: 1, deliveryKey: 1 },
      { unique: true, timeoutMS },
    ),
    collection.createIndex(
      { ...prefix, scope: 1, messageKey: 1 },
      { unique: true, timeoutMS },
    ),
    collection.createIndex(
      {
        ...prefix,
        scope: 1,
        sentAt: -1,
        ...(sealed ? { receivedAt: -1 as const, _id: -1 as const } : {}),
      },
      { timeoutMS },
    ),
  ]);
  return {
    async record(record): Promise<"recorded" | "duplicate"> {
      try {
        // Explicit allowlist also protects callers that pass extra runtime fields.
        await collection.insertOne(
          {
            scope: record.scope,
            deliveryKey: record.deliveryKey,
            messageKey: record.messageKey,
            choice: record.choice,
            sentAt: new Date(record.sentAt),
            receivedAt: sealed
              ? new Date(record.receivedAt)
              : record.receivedAt,
            ...(sealed ?? {}),
          },
          { timeoutMS, writeConcern: { w: "majority" } },
        );
        return "recorded";
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) {
          return "duplicate";
        }
        throw error;
      }
    },
    async latest(scope): Promise<TestReplySummary | null> {
      // Normalize only in the query, never rewrite append-only observations.
      // BSON type ordering alone would rank Date ahead of newer string dates.
      const reply = sealed
        ? await collection
            .aggregate<StoredReply>(
              [
                { $match: { scope, ...scopeFilter } },
                {
                  $set: {
                    sentAt: { $toDate: "$sentAt" },
                    receivedAt: { $toDate: "$receivedAt" },
                  },
                },
                { $sort: { sentAt: -1, receivedAt: -1, _id: -1 } },
                { $limit: 1 },
                { $project: { _id: 0, choice: 1, sentAt: 1, receivedAt: 1 } },
              ],
              { timeoutMS },
            )
            .next()
        : await collection.findOne(
            { scope, ...scopeFilter },
            {
              sort: { sentAt: -1 },
              projection: { _id: 0, choice: 1, sentAt: 1, receivedAt: 1 },
              timeoutMS,
            },
          );
      return reply === null
        ? null
        : {
            choice: reply.choice,
            sentAt: new Date(reply.sentAt).toISOString(),
            receivedAt:
              reply.receivedAt instanceof Date
                ? reply.receivedAt.toISOString()
                : reply.receivedAt,
          };
    },
  };
}
