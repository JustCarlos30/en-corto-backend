import type {
  ConnectionProvider,
  ConnectionStore,
  ConnectionSummary,
  StoredConnection,
  TestMode,
} from "@yacayo/application";
import type { Db } from "mongodb";

type Scope = { businessId: string; mode: TestMode };
type RequestDoc = Scope & {
  _id: string;
  operatorId: string;
  provider: ConnectionProvider;
  status: "issued" | "started" | "done";
  expiresAt: Date;
  purgeAt: Date;
  stateHash?: string;
  bindingHash?: string;
  verifier?: string;
  createdAt: Date;
};
type ConnectionDoc = Scope &
  Omit<StoredConnection, "connectedAt"> & {
    _id: string;
    connectedAt: Date;
    closedBy?: string;
    closedAt?: Date;
  };

const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };

export async function openConnectionStore(
  db: Db,
  scope: Scope,
): Promise<ConnectionStore> {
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
      const doc = await requests.findOneAndUpdate(
        {
          _id: key("request", tokenHash),
          ...scope,
          operatorId,
          status: "issued",
          expiresAt: { $gt: now },
        },
        { $set: { status: "started", ...pending } },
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
    async close(provider, status, by, now) {
      const result = await connections.updateOne(
        { _id: key(provider), ...scope, status: "active" },
        {
          $set: { status, closedBy: by, closedAt: now },
          $unset: { refreshToken: "" },
        },
        options,
      );
      return result.modifiedCount === 1;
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
