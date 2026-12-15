import type {
  AppConnectReturn,
  ConnectionCloseQueue,
  ConnectionProvider,
  ConnectionReturnStore,
  ConnectionStore,
  ConnectionSummary,
  SealedCode,
  StoredConnection,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";

type Scope = { businessId: string; mode: TestMode };
type RequestDoc = Scope & {
  _id: string;
  operatorId: string;
  provider: ConnectionProvider;
  status: "issued" | "started" | "returned" | "done";
  expiresAt: Date;
  purgeAt: Date;
  stateHash?: string;
  bindingHash?: string;
  verifier?: string;
  /** Con bearer (D8): sesión de la app que empezó y vuelta fija. */
  sessionId?: string;
  returnTo?: AppConnectReturn;
  /** Regreso de Google ya capturado: digest del ticket y código sellado. */
  ticketHash?: string;
  code?: SealedCode;
  createdAt: Date;
};
type ConnectionDoc = Scope &
  Omit<StoredConnection, "connectedAt"> & {
    _id: string;
    connectedAt: Date;
    closedBy?: string;
    closedAt?: Date;
    /** Desconexión pedida desde el panel; el worker la atiende. */
    closeRequestedBy?: string;
    closeRequestedAt?: Date;
    /** El proveedor no confirmó la revocación al cerrar. */
    revokeUnconfirmed?: boolean;
  };

const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };

export async function openConnectionStore(
  db: Db,
  scope: Scope,
): Promise<ConnectionStore & ConnectionCloseQueue & ConnectionReturnStore> {
  const requests = db.collection<RequestDoc>("oauth_requests");
  const connections = db.collection<ConnectionDoc>("oauth_connections");
  const key = (...parts: string[]) =>
    JSON.stringify([scope.businessId, scope.mode, ...parts]);
  await Promise.all([
    requests.createIndex(
      { businessId: 1, mode: 1, stateHash: 1 },
      {
        unique: true,
        partialFilterExpression: { stateHash: { $type: "string" } },
      },
    ),
    // El enlace vale 10 minutos; el registro se purga un día después.
    requests.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
  const summary = (doc: ConnectionDoc): ConnectionSummary => ({
    provider: doc.provider,
    account: doc.account,
    scopes: doc.scopes,
    status: doc.status,
    connectedBy: doc.connectedBy,
    connectedAt: doc.connectedAt.toISOString(),
    ...(doc.closeRequestedAt ? { closing: true } : {}),
    ...(doc.revokeUnconfirmed ? { revokeUnconfirmed: true } : {}),
  });
  return {
    async issue(request, now) {
      await requests.insertOne(
        {
          ...scope,
          _id: key("request", request.tokenHash),
          operatorId: request.operatorId,
          provider: request.provider,
          status: "issued",
          expiresAt: request.expiresAt,
          purgeAt: new Date(request.expiresAt.getTime() + 86_400_000),
          createdAt: now,
        },
        options,
      );
    },
    async start(tokenHash, operatorId, pending, now) {
      // Sin campos undefined: el driver los guardaría como null.
      const { sessionId, returnTo, ...base } = pending;
      const doc = await requests.findOneAndUpdate(
        {
          _id: key("request", tokenHash),
          ...scope,
          operatorId,
          status: "issued",
          expiresAt: { $gt: now },
        },
        {
          $set: {
            status: "started",
            ...base,
            ...(sessionId && returnTo ? { sessionId, returnTo } : {}),
          },
        },
        { returnDocument: "after", includeResultMetadata: false, ...options },
      );
      return doc ? { provider: doc.provider } : null;
    },
    async complete(stateHash, bindingHash, now) {
      const doc = await requests.findOneAndUpdate(
        {
          ...scope,
          stateHash,
          bindingHash,
          status: "started",
          // Las solicitudes con bearer nunca se completan con cookie.
          returnTo: { $exists: false },
          expiresAt: { $gt: now },
        },
        { $set: { status: "done" }, $unset: { verifier: "" } },
        { returnDocument: "before", includeResultMetadata: false, ...options },
      );
      return doc?.verifier
        ? {
            operatorId: doc.operatorId,
            provider: doc.provider,
            verifier: doc.verifier,
          }
        : null;
    },
    async capture(stateHash, outcome, now) {
      const filter = {
        ...scope,
        stateHash,
        returnTo: { $type: "string" as const },
      };
      const doc = await requests.findOneAndUpdate(
        { ...filter, status: "started", expiresAt: { $gt: now } },
        outcome === "denied"
          ? { $set: { status: "done" }, $unset: { verifier: "" } }
          : {
              $set: {
                status: "returned",
                ticketHash: outcome.ticketHash,
                code: outcome.code,
                expiresAt: outcome.expiresAt,
              },
            },
        { returnDocument: "before", includeResultMetadata: false, ...options },
      );
      if (doc?.returnTo)
        return {
          provider: doc.provider,
          returnTo: doc.returnTo,
          result: outcome === "denied" ? "denied" : "captured",
        };
      // Vencida o ya usada: solo se dice adónde volver; no cambia nada.
      const old = await requests.findOne(filter, {
        projection: { provider: 1, returnTo: 1 },
      });
      return old?.returnTo
        ? { provider: old.provider, returnTo: old.returnTo, result: "expired" }
        : null;
    },
    async redeem(request, now) {
      const doc = await requests.findOneAndUpdate(
        {
          ...scope,
          stateHash: request.stateHash,
          ticketHash: request.ticketHash,
          bindingHash: request.bindingHash,
          operatorId: request.operatorId,
          sessionId: request.sessionId,
          provider: request.provider,
          status: "returned",
          expiresAt: { $gt: now },
        },
        { $set: { status: "done" }, $unset: { verifier: "", code: "" } },
        { returnDocument: "before", includeResultMetadata: false, ...options },
      );
      return doc?.verifier && doc.code
        ? { verifier: doc.verifier, code: doc.code }
        : null;
    },
    async save(connection) {
      await connections.replaceOne(
        { _id: key(connection.provider), ...scope },
        {
          ...scope,
          ...connection,
          connectedAt: new Date(connection.connectedAt),
        },
        { upsert: true, ...options },
      );
    },
    async get(provider) {
      const doc = await connections.findOne({ _id: key(provider), ...scope });
      return doc
        ? {
            ...summary(doc),
            ...(doc.refreshToken ? { refreshToken: doc.refreshToken } : {}),
          }
        : null;
    },
    async rotate(provider, refreshToken) {
      await connections.updateOne(
        { _id: key(provider), ...scope, status: "active" },
        { $set: { refreshToken } },
        options,
      );
    },
    async close(provider, status, by, now, outcome) {
      const unconfirmed = outcome?.revokeConfirmed === false;
      const result = await connections.updateOne(
        { _id: key(provider), ...scope, status: "active" },
        {
          $set: {
            status,
            closedBy: by,
            closedAt: now,
            ...(unconfirmed ? { revokeUnconfirmed: true } : {}),
          },
          $unset: {
            refreshToken: "",
            closeRequestedBy: "",
            closeRequestedAt: "",
            ...(unconfirmed ? {} : { revokeUnconfirmed: "" }),
          },
        },
        options,
      );
      return result.modifiedCount === 1;
    },
    async requestClose(provider, by, now) {
      // Solo marca: el token sigue cifrado hasta que el worker lo revoca.
      const result = await connections.updateOne(
        { _id: key(provider), ...scope, status: "active" },
        { $set: { closeRequestedBy: by, closeRequestedAt: now } },
        options,
      );
      return result.matchedCount === 1;
    },
    async pendingClose() {
      const docs = await connections
        .find(
          { ...scope, status: "active", closeRequestedAt: { $exists: true } },
          { projection: { _id: 0, provider: 1, closeRequestedBy: 1 } },
        )
        .sort({ closeRequestedAt: 1 })
        .limit(20)
        .toArray();
      return docs.map((d) => ({
        provider: d.provider,
        by: d.closeRequestedBy ?? "panel",
      }));
    },
    async list() {
      const docs = await connections
        .find({ ...scope }, { projection: { refreshToken: 0 } })
        .limit(20)
        .toArray();
      return docs.map(summary);
    },
  };
}
