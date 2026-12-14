import { randomUUID } from "node:crypto";
import type {
  TestMode,
  WebIdentityStatus,
  WebLoginStore,
} from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";

// Entrar a la web con Google (ADR 0020), a nivel plataforma:
// - web_login_requests: enlaces de «Vincular Google» y viajes a Google
//   (state, nonce y PKCE). Viven minutos y se purgan solos (TTL).
// - web_identities: sub de Google ↔ operadora, con estado. Solo se guarda el
//   correo enmascarado; nunca tokens de Google. Una identidad activa por sub y
//   una por operadora (índices únicos parciales). Las vinculaciones que
//   terminan se conservan 30 días como auditoría y luego se purgan (TTL).

type Scope = { businessId: string; mode: TestMode };

type RequestDoc = Scope & {
  _id: string;
  kind: "link" | "login";
  status: "issued" | "started" | "done";
  operatorId?: string;
  tokenHash?: string;
  stateHash?: string;
  bindingHash?: string;
  nonceHash?: string;
  verifier?: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  purgeAt: Date;
};

type IdentityDoc = Scope & {
  _id: string;
  sub: string;
  /** Enmascarado (a***@gmail.com). */
  email: string;
  /** Código corto que la operadora ve en su pantalla al vincular. */
  code?: string;
  operatorId: string;
  status: WebIdentityStatus;
  createdAt: Date;
  updatedAt: Date;
  /** Vigencia de la confirmación pendiente. */
  expiresAt?: Date;
  /** La confirmación ya se reclamó para enviarse por WhatsApp. */
  promptClaimedAt?: Date;
  confirmedAt?: Date;
  endedAt?: Date;
  /** Solo en identidades que no están activas. */
  purgeAt?: Date;
};

const REQUEST_RETENTION_MS = 86_400_000;
const AUDIT_RETENTION_MS = 30 * 86_400_000;
const timeoutMS = 2_000;
const options = { writeConcern: { w: "majority" as const }, timeoutMS };

export async function openWebLoginStore(
  db: Db,
  scope: Scope,
): Promise<WebLoginStore> {
  if (!scope.businessId || !["preview", "live"].includes(scope.mode))
    throw new Error("Invalid web login scope");
  const requests = db.collection<RequestDoc>("web_login_requests");
  const identities = db.collection<IdentityDoc>("web_identities");
  const key = (...parts: string[]) =>
    JSON.stringify([scope.businessId, scope.mode, ...parts]);
  const active = { status: "active" as const };
  await Promise.all([
    requests.createIndex(
      { businessId: 1, mode: 1, stateHash: 1 },
      {
        unique: true,
        partialFilterExpression: { stateHash: { $type: "string" } },
        timeoutMS,
      },
    ),
    requests.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0, timeoutMS }),
    // Una identidad Google = una operadora; una operadora = una identidad activa.
    identities.createIndex(
      { businessId: 1, mode: 1, sub: 1 },
      { unique: true, partialFilterExpression: active, timeoutMS },
    ),
    identities.createIndex(
      { businessId: 1, mode: 1, operatorId: 1 },
      { unique: true, partialFilterExpression: active, timeoutMS },
    ),
    identities.createIndex(
      { businessId: 1, mode: 1, operatorId: 1, status: 1, createdAt: -1 },
      { timeoutMS },
    ),
    identities.createIndex(
      { businessId: 1, mode: 1, status: 1, createdAt: 1 },
      { timeoutMS },
    ),
    identities.createIndex(
      { purgeAt: 1 },
      { expireAfterSeconds: 0, timeoutMS },
    ),
  ]);
  const ended = (status: WebIdentityStatus, now: Date) => ({
    $set: {
      status,
      endedAt: now,
      updatedAt: now,
      purgeAt: new Date(now.getTime() + AUDIT_RETENTION_MS),
    },
  });

  return {
    async issueLink(link, now) {
      if (!link.tokenHash || !link.operatorId) throw new Error("Invalid link");
      await requests.insertOne(
        {
          ...scope,
          _id: key("link", link.tokenHash),
          kind: "link",
          status: "issued",
          operatorId: link.operatorId,
          tokenHash: link.tokenHash,
          expiresAt: link.expiresAt,
          createdAt: now,
          updatedAt: now,
          purgeAt: new Date(link.expiresAt.getTime() + REQUEST_RETENTION_MS),
        },
        options,
      );
    },
    async startLogin(request, now) {
      const { tokenHash, expiresAt, ...pending } = request;
      const purgeAt = new Date(expiresAt.getTime() + REQUEST_RETENTION_MS);
      if (tokenHash) {
        // Solo el último enlace emitido a la operadora sirve: uno anterior
        // (quizá interceptado) ya no arranca aunque no haya vencido.
        const link = await requests.findOne(
          { ...scope, _id: key("link", tokenHash), kind: "link" },
          { projection: { _id: 0, operatorId: 1, createdAt: 1 }, timeoutMS },
        );
        if (!link?.operatorId) return null;
        const newer = await requests.findOne(
          {
            ...scope,
            kind: "link",
            operatorId: link.operatorId,
            createdAt: { $gt: link.createdAt },
          },
          { projection: { _id: 1 }, timeoutMS },
        );
        if (newer) return null;
        // El enlace se consume aquí: una sola vez y antes de vencer.
        const doc = await requests.findOneAndUpdate(
          {
            ...scope,
            _id: key("link", tokenHash),
            kind: "link",
            status: "issued",
            expiresAt: { $gt: now },
          },
          {
            $set: {
              status: "started",
              ...pending,
              expiresAt,
              updatedAt: now,
              purgeAt,
            },
          },
          { ...options, returnDocument: "after", includeResultMetadata: false },
        );
        return doc?.operatorId ? { operatorId: doc.operatorId } : null;
      }
      await requests.insertOne(
        {
          ...scope,
          _id: key("login", pending.stateHash),
          kind: "login",
          status: "started",
          ...pending,
          expiresAt,
          createdAt: now,
          updatedAt: now,
          purgeAt,
        },
        options,
      );
      return {};
    },
    async completeLogin(stateHash, bindingHash, now) {
      const doc = await requests.findOneAndUpdate(
        {
          ...scope,
          stateHash,
          bindingHash,
          status: "started",
          expiresAt: { $gt: now },
        },
        {
          $set: { status: "done", updatedAt: now },
          $unset: { verifier: "", nonceHash: "" },
        },
        { ...options, returnDocument: "before", includeResultMetadata: false },
      );
      return doc?.verifier && doc.nonceHash
        ? {
            ...(doc.operatorId ? { operatorId: doc.operatorId } : {}),
            nonceHash: doc.nonceHash,
            verifier: doc.verifier,
          }
        : null;
    },
    async activeOperator(sub) {
      const doc = await identities.findOne(
        { ...scope, sub, status: "active" },
        { projection: { _id: 0, operatorId: 1 }, timeoutMS },
      );
      return doc?.operatorId ?? null;
    },
    async active(operatorId) {
      const doc = await identities.findOne(
        { ...scope, operatorId, status: "active" },
        {
          projection: { _id: 0, email: 1, confirmedAt: 1, createdAt: 1 },
          timeoutMS,
        },
      );
      return doc
        ? { email: doc.email, since: doc.confirmedAt ?? doc.createdAt }
        : null;
    },
    async propose(identity, now) {
      const owner = await identities.findOne(
        { ...scope, sub: identity.sub, status: "active" },
        { projection: { _id: 0, operatorId: 1 }, timeoutMS },
      );
      if (owner)
        return owner.operatorId === identity.operatorId ? "linked" : "taken";
      // La última vinculación pedida reemplaza a cualquier otra pendiente suya.
      await identities.updateMany(
        { ...scope, operatorId: identity.operatorId, status: "pending" },
        ended("superseded", now),
        options,
      );
      await identities.insertOne(
        {
          ...scope,
          _id: randomUUID(),
          sub: identity.sub,
          email: identity.email,
          ...(identity.code ? { code: identity.code } : {}),
          operatorId: identity.operatorId,
          status: "pending",
          createdAt: now,
          updatedAt: now,
          expiresAt: identity.expiresAt,
          purgeAt: new Date(identity.expiresAt.getTime() + AUDIT_RETENTION_MS),
        },
        options,
      );
      return "pending";
    },
    async claimPrompt(now) {
      const doc = await identities.findOneAndUpdate(
        {
          ...scope,
          status: "pending",
          expiresAt: { $gt: now },
          promptClaimedAt: { $exists: false },
        },
        { $set: { promptClaimedAt: now, updatedAt: now } },
        {
          ...options,
          sort: { createdAt: 1, _id: 1 },
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
      return doc
        ? {
            id: doc._id,
            operatorId: doc.operatorId,
            email: doc.email,
            ...(doc.code ? { code: doc.code } : {}),
          }
        : null;
    },
    async answer(operatorId, accept, now, promptId) {
      // Solo cuenta la respuesta a una confirmación que sí se le mostró.
      const pending = await identities.findOne(
        {
          ...scope,
          operatorId,
          status: "pending",
          expiresAt: { $gt: now },
          promptClaimedAt: { $type: "date" },
        },
        { sort: { createdAt: -1 }, timeoutMS },
      );
      if (!pending) return "none";
      const still = { ...scope, _id: pending._id, status: "pending" as const };
      // ¿Responde a otra confirmación (ya reemplazada) o, sin botón, hay otra
      // confirmación enviada y aún vigente a la que podría estar respondiendo?
      // Entonces no se activa nada y la pendiente se rechaza: quizá es de
      // quien interceptó un enlace y se coló después de la suya.
      const stale =
        promptId !== undefined
          ? promptId !== pending._id
          : accept &&
            (await identities.findOne(
              {
                ...scope,
                operatorId,
                _id: { $ne: pending._id },
                status: { $in: ["pending", "superseded"] },
                promptClaimedAt: { $type: "date" },
                expiresAt: { $gt: now },
              },
              { projection: { _id: 1 }, timeoutMS },
            )) !== null;
      if (stale) {
        await identities.updateOne(still, ended("rejected", now), options);
        return "stale";
      }
      if (!accept) {
        const result = await identities.updateOne(
          still,
          ended("rejected", now),
          options,
        );
        return result.modifiedCount === 1
          ? { status: "rejected", email: pending.email }
          : "none";
      }
      const owner = await identities.findOne(
        { ...scope, sub: pending.sub, status: "active" },
        { projection: { _id: 0, operatorId: 1 }, timeoutMS },
      );
      if (owner && owner.operatorId !== operatorId) {
        await identities.updateOne(still, ended("rejected", now), options);
        return "taken";
      }
      if (owner) {
        await identities.updateOne(still, ended("superseded", now), options);
        return { status: "active", email: pending.email };
      }
      // La nueva reemplaza a la activa anterior de esta operadora.
      await identities.updateMany(
        { ...scope, operatorId, status: "active" },
        ended("revoked", now),
        options,
      );
      try {
        const result = await identities.updateOne(
          { ...still, expiresAt: { $gt: now } },
          {
            $set: { status: "active", confirmedAt: now, updatedAt: now },
            $unset: { expiresAt: "", purgeAt: "" },
          },
          options,
        );
        return result.modifiedCount === 1
          ? { status: "active", email: pending.email }
          : "none";
      } catch (error) {
        // Otra operadora confirmó la misma identidad al mismo tiempo.
        if (!(error instanceof MongoServerError) || error.code !== 11000)
          throw error;
        await identities.updateOne(still, ended("rejected", now), options);
        return "taken";
      }
    },
    async unlink(operatorId, now) {
      await identities.updateMany(
        { ...scope, operatorId, status: "pending" },
        ended("superseded", now),
        options,
      );
      const doc = await identities.findOneAndUpdate(
        { ...scope, operatorId, status: "active" },
        ended("revoked", now),
        { ...options, includeResultMetadata: false },
      );
      return doc?.email ?? null;
    },
  };
}
