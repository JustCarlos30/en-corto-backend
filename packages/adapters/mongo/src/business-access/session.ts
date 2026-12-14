import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  BUSINESS_SESSION_MS,
  type BusinessAuthStore,
} from "@encorto/application";
import { type Collection, MongoServerError } from "mongodb";
import {
  type AuthScope,
  type LoginRequest,
  RETENTION_MS,
  timeoutMS,
  validExpiry,
  writeOptions,
} from "./records.js";

// Sesión de negocio: canje del enlace, validación y revocación por operador.
export function sessionOperations(
  collection: Collection<LoginRequest>,
  scope: AuthScope,
): Pick<
  BusinessAuthStore,
  "exchangeLink" | "session" | "revoke" | "openSignupSession"
> {
  return {
    async openSignupSession(operatorId, sessionHash, now, expiresAt, identity) {
      if (
        !operatorId ||
        !sessionHash ||
        !validExpiry(now, expiresAt, BUSINESS_SESSION_MS) ||
        (identity !== undefined && !identity)
      )
        return false;
      // Cada sesión abierta sin solicitud (Google, «Entrar», alta) lleva un
      // `minute` negativo y aleatorio: el índice único por minuto solo frena
      // las solicitudes de enlace, nunca dos sesiones de la misma operadora.
      for (let attempt = 0; ; attempt++) {
        const id = randomUUID();
        try {
          await collection.insertOne(
            {
              _id: id,
              ...scope,
              operatorId,
              messageKey: createHash("sha256")
                .update(`signup:${id}`)
                .digest("hex"),
              minute: -randomInt(1, 2 ** 47),
              status: "active",
              createdAt: now,
              updatedAt: now,
              authenticatedAt: now,
              grantId: randomUUID(),
              sessionHash,
              sessionExpiresAt: expiresAt,
              ...(identity ? { webIdentity: identity } : {}),
              purgeAt: new Date(expiresAt.getTime() + RETENTION_MS),
            },
            writeOptions,
          );
          return true;
        } catch (error) {
          // Solo un choque (improbable) del minuto aleatorio se reintenta.
          if (
            attempt < 2 &&
            error instanceof MongoServerError &&
            error.code === 11000 &&
            error.keyPattern?.minute === 1
          )
            continue;
          throw error;
        }
      }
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
        { projection: { _id: 0, operatorId: 1, webIdentity: 1 }, timeoutMS },
      );
      return request === null
        ? null
        : {
            operatorId: request.operatorId,
            ...(request.webIdentity ? { identity: request.webIdentity } : {}),
          };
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
