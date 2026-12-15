import { randomUUID } from "node:crypto";
import type {
  GoogleLoginClient,
  GoogleLoginScope,
  TestMode,
  WebIdentityStatus,
  WebLoginStore,
} from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";

// Entrar a la web con Google (ADR 0020), a nivel plataforma:
// - web_login_requests: viajes a Google (state, nonce y PKCE) y códigos de
//   canje del callback (`kind: "exchange"`, D19: solo el digest, 60 s, un solo
//   uso). Viven minutos y se purgan solos (TTL). Los enlaces viejos de
//   «Vincular Google» que queden (`kind: "link"`) ya no se usan y se purgan igual.
// - web_identities: sub de Google ↔ operadora, con estado; se lee la activa y
//   se vincula en el primer login (D19). Solo se guarda el correo enmascarado; nunca tokens de Google. Una identidad activa por sub y
//   una por operadora (índices únicos parciales). Las vinculaciones que
//   terminan se conservan 30 días como auditoría y luego se purgan (TTL).

type Scope = { businessId: string; mode: TestMode };

type RequestDoc = Scope & {
  _id: string;
  kind: "link" | "login" | "exchange";
  status: "issued" | "started" | "done";
  /** Login: a dónde vuelve el callback (sin campo = dashboard). */
  client?: GoogleLoginClient;
  /** Reto S256 de la app (login y su código de canje). */
  clientChallenge?: string;
  /** Canje: digest del código de un solo uso. */
  codeHash?: string;
  /** Canje: `sub` de Google y alcance de la sesión que abre. */
  identity?: string;
  scope?: GoogleLoginScope;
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
            client: doc.client === "app" ? "app" : "dashboard",
            ...(doc.clientChallenge
              ? { clientChallenge: doc.clientChallenge }
              : {}),
          }
        : null;
    },
    async link(identity, now) {
      try {
        await identities.insertOne(
          {
            ...scope,
            _id: key("identity", identity.sub, randomUUID()),
            sub: identity.sub,
            email: identity.email,
            operatorId: identity.operatorId,
            status: "active",
            createdAt: now,
            updatedAt: now,
            confirmedAt: now,
          },
          options,
        );
        return "linked";
      } catch (error) {
        // Índices únicos parciales: una identidad activa por sub y por operadora.
        if (error instanceof MongoServerError && error.code === 11000)
          return "taken";
        throw error;
      }
    },
    async issueExchange(exchange, now) {
      const { expiresAt, ...rest } = exchange;
      await requests.insertOne(
        {
          ...scope,
          _id: key("exchange", rest.codeHash),
          kind: "exchange",
          status: "issued",
          ...rest,
          expiresAt,
          createdAt: now,
          updatedAt: now,
          purgeAt: new Date(expiresAt.getTime() + REQUEST_RETENTION_MS),
        },
        options,
      );
    },
    async takeExchange(codeHash, clientChallenge, now) {
      const doc = await requests.findOneAndUpdate(
        {
          ...scope,
          _id: key("exchange", codeHash),
          kind: "exchange",
          status: "issued",
          expiresAt: { $gt: now },
          // Sin reto guardado no se acepta verificador, y al revés.
          clientChallenge: clientChallenge ?? { $exists: false },
        },
        { $set: { status: "done", updatedAt: now } },
        { ...options, returnDocument: "before", includeResultMetadata: false },
      );
      return doc?.operatorId && doc.identity && doc.scope
        ? {
            operatorId: doc.operatorId,
            identity: doc.identity,
            scope: doc.scope,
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
