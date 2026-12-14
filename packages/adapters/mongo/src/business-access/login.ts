import { createHash, randomUUID } from "node:crypto";
import { type BusinessAuthStore, LOGIN_LINK_MS } from "@encorto/application";
import { type Collection, MongoServerError } from "mongodb";
import {
  type AuthScope,
  CLAIM_MS,
  type LoginRequest,
  RETENTION_MS,
  validExpiry,
  writeOptions,
} from "./records.js";

// Solicitud de enlace: encolado único por mensaje/minuto, reclamo y emisión.
export function loginOperations(
  collection: Collection<LoginRequest>,
  scope: AuthScope,
): Pick<BusinessAuthStore, "queueLogin" | "claimLogin" | "issueLink"> {
  return {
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
  };
}
