import type { BusinessAuthStore } from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";

type ExchangeWindow = {
  businessId: string;
  mode: "preview" | "live";
  minute: number;
  total: number;
  peers: { key: string; count: number }[];
  purgeAt: Date;
};

const MINUTE_MS = 60_000;
const timeoutMS = 2_000;
const writeOptions = { timeoutMS, writeConcern: { w: "majority" as const } };

export async function openBusinessExchangeLimit(
  db: Db,
  businessId: string,
  mode: "preview" | "live",
): Promise<BusinessAuthStore["reserveExchange"]> {
  const collection = db.collection<ExchangeWindow>("business_exchange_limits");
  await Promise.all([
    collection.createIndex(
      { businessId: 1, mode: 1, minute: 1 },
      { unique: true, timeoutMS },
    ),
    collection.createIndex(
      { purgeAt: 1 },
      { expireAfterSeconds: 0, timeoutMS },
    ),
  ]);

  return async (peerKey, now, limits) => {
    if (
      !/^[a-fA-F0-9]{64}$/.test(peerKey) ||
      !Number.isFinite(now.getTime()) ||
      !Number.isSafeInteger(limits.perPeer) ||
      limits.perPeer <= 0 ||
      !Number.isSafeInteger(limits.perBusiness) ||
      limits.perBusiness <= 0
    ) {
      throw new Error("Invalid exchange reservation");
    }
    const key = peerKey.toLowerCase();
    const minute = Math.floor(now.getTime() / MINUTE_MS);
    const end = (minute + 1) * MINUTE_MS;
    const scope = { businessId, mode, minute };

    // Initialize only the bounded window, never a document per rejected peer.
    // The unique scope index resolves simultaneous first requests from replicas.
    try {
      await collection.updateOne(
        scope,
        {
          $setOnInsert: {
            ...scope,
            total: 0,
            peers: [],
            purgeAt: new Date(end + MINUTE_MS),
          },
        },
        { ...writeOptions, upsert: true },
      );
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) {
        throw error;
      }
      // Only a competing initialization on the exact unique scope is expected.
      if (
        error.keyPattern?.businessId !== 1 ||
        error.keyPattern?.mode !== 1 ||
        error.keyPattern?.minute !== 1
      ) {
        throw error;
      }
    }

    // Both quotas are checked and charged in one conditional document update.
    // Fixed field names and an array keep digest values out of Mongo field paths.
    const result = await collection.updateOne(
      {
        ...scope,
        total: { $lt: limits.perBusiness },
        peers: {
          $not: { $elemMatch: { key, count: { $gte: limits.perPeer } } },
        },
      },
      [
        {
          $set: {
            total: { $add: ["$total", 1] },
            peers: {
              $cond: [
                { $in: [key, "$peers.key"] },
                {
                  $map: {
                    input: "$peers",
                    as: "peer",
                    in: {
                      key: "$$peer.key",
                      count: {
                        $add: [
                          "$$peer.count",
                          { $cond: [{ $eq: ["$$peer.key", key] }, 1, 0] },
                        ],
                      },
                    },
                  },
                },
                { $concatArrays: ["$peers", [{ key, count: 1 }]] },
              ],
            },
          },
        },
      ],
      writeOptions,
    );
    return result.modifiedCount === 1
      ? 0
      : Math.ceil((end - now.getTime()) / 1_000);
  };
}
