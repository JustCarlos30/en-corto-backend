import type {
  TestMode,
  WebIdentityStatus,
  WebLoginStore,
} from "@encorto/application";
import type { Db } from "mongodb";

// Entrar a la web con Google (ADR 0020), a nivel plataforma:
// - web_login_requests: viajes a Google (state, nonce y PKCE). Viven minutos
//   y se purgan solos (TTL). Los enlaces viejos de «Vincular Google» que
//   queden (`kind: "link"`) ya no se usan y se purgan igual.
// - web_identities: sub de Google ↔ operadora, con estado; aquí solo se lee
//   la activa. Solo se guarda el correo enmascarado; nunca tokens de Google. Una identidad activa por sub y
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
  const _ended = (status: WebIdentityStatus, now: Date) => ({
    $set: {
      status,
      endedAt: now,
      updatedAt: now,
      purgeAt: new Date(now.getTime() + AUDIT_RETENTION_MS),
    },
  });

  return {
    async startLogin(request, now) {
      const { expiresAt, ...pending } = request;
      const purgeAt = new Date(expiresAt.getTime() + REQUEST_RETENTION_MS);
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
  };
}
