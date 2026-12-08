import { createHash, randomUUID } from "node:crypto";
import {
  BUSINESS_SESSION_MS,
  type BusinessAuthStore,
  LOGIN_LINK_MS,
} from "@yacayo/application";
import { type Db, MongoServerError } from "mongodb";
import { openBusinessExchangeLimit } from "./business-exchange-limit.js";

export type LoginRequest = {
  _id: string;
  businessId: string;
  mode: "preview" | "live";
  operatorId: string;
  messageKey: string;
  minute: number;
  status: "queued" | "processing" | "issued" | "active" | "revoked";
  createdAt: Date;
  // Optional on persisted legacy requests; populated by every new transition.
  updatedAt?: Date;
  claimedAt?: Date;
  revokedAt?: Date;
  linkHash?: string;
  linkExpiresAt?: Date;
  sessionHash?: string;
  sessionExpiresAt?: Date;
  authenticatedAt?: Date;
  grantId?: string;
  purgeAt: Date;
};

const CLAIM_MS = 300_000;
// Keep deduplication/rate-limit keys beyond credential expiry and TTL monitor lag.
const RETENTION_MS = 86_400_000;
const timeoutMS = 2_000;
const writeOptions = { timeoutMS, writeConcern: { w: "majority" as const } };

function validExpiry(now: Date, expiresAt: Date, maximum: number): boolean {
  const lifetime = expiresAt.getTime() - now.getTime();
  return lifetime > 0 && lifetime <= maximum;
}

export async function openBusinessAuthStore(
  db: Db,
  businessId: string,
  mode: "preview" | "live",
): Promise<BusinessAuthStore> {
  if (!businessId || (mode !== "preview" && mode !== "live")) {
    throw new Error("Invalid business auth scope");
  }
  const collection = db.collection<LoginRequest>("business_auth_requests");
  const scope = { businessId, mode };
  const reserveExchange = await openBusinessExchangeLimit(db, businessId, mode);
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

  return {
    reserveExchange,
    async queueLogin(operatorId, messageKey, now) {
      if (!operatorId || !messageKey || !Number.isFinite(now.getTime())) {
        throw new Error("Invalid login request");
      }
      try {
        await collection.insertOne(
          {
            _id: randomUUID(),
            ...scope,
            operatorId,
            // Provider message identifiers are not persisted verbatim.
            messageKey: createHash("sha256").update(messageKey).digest("hex"),
            minute: Math.floor(now.getTime() / 60_000),
            status: "queued",
            createdAt: now,
            updatedAt: now,
            purgeAt: new Date(now.getTime() + RETENTION_MS),
          },
          writeOptions,
        );
        return "queued";
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) {
          return "ignored";
        }
        throw error;
      }
    },
    async claimLogin(now) {
      const request = await collection.findOneAndUpdate(
        {
          ...scope,
          status: "queued",
          createdAt: { $gt: new Date(now.getTime() - CLAIM_MS), $lte: now },
          purgeAt: { $gt: now },
        },
        { $set: { status: "processing", claimedAt: now, updatedAt: now } },
        {
          ...writeOptions,
          sort: { createdAt: 1, _id: 1 },
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
      return request === null
        ? null
        : { requestId: request._id, operatorId: request.operatorId };
    },
    async issueLink(requestId, linkHash, now, expiresAt) {
      if (!linkHash || !validExpiry(now, expiresAt, LOGIN_LINK_MS))
        return false;
      const result = await collection.updateOne(
        {
          ...scope,
          _id: requestId,
          status: "processing",
          claimedAt: { $gt: new Date(now.getTime() - CLAIM_MS), $lte: now },
          purgeAt: { $gt: now },
        },
        {
          $set: {
            status: "issued",
            linkHash,
            linkExpiresAt: expiresAt,
            updatedAt: now,
          },
        },
        writeOptions,
      );
      return result.modifiedCount === 1;
    },
    async exchangeLink(linkHash, sessionHash, now, expiresAt) {
      if (
        !linkHash ||
        !sessionHash ||
        linkHash === sessionHash ||
        !validExpiry(now, expiresAt, BUSINESS_SESSION_MS)
      ) {
        return null;
      }
      const request = await collection.findOneAndUpdate(
        {
          ...scope,
          status: "issued",
          linkHash,
          linkExpiresAt: { $gt: now },
          purgeAt: { $gt: now },
        },
        {
          $set: {
            status: "active",
            authenticatedAt: now,
            grantId: randomUUID(),
            updatedAt: now,
            sessionHash,
            sessionExpiresAt: expiresAt,
            purgeAt: new Date(expiresAt.getTime() + RETENTION_MS),
          },
          $unset: { linkHash: "", linkExpiresAt: "" },
        },
        {
          ...writeOptions,
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
      return request === null ? null : { operatorId: request.operatorId };
    },
    async session(sessionHash, now) {
      const request = await collection.findOne(
        {
          ...scope,
          status: "active",
          sessionHash,
          sessionExpiresAt: { $gt: now },
          purgeAt: { $gt: now },
        },
        { projection: { _id: 0, operatorId: 1 }, timeoutMS },
      );
      return request === null ? null : { operatorId: request.operatorId };
    },
    async revoke(sessionHash) {
      const session = await collection.findOne(
        { ...scope, status: "active", sessionHash },
        { projection: { operatorId: 1 }, timeoutMS },
      );
      if (!session) return;
      await collection.updateMany(
        { ...scope, status: "active", operatorId: session.operatorId },
        {
          $set: { status: "revoked" },
          $currentDate: { updatedAt: true, revokedAt: true },
          $unset: { sessionHash: "", sessionExpiresAt: "" },
        },
        writeOptions,
      );
    },
  };
}
