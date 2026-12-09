import type {
  ChatTask,
  Operation,
  OperatorChatStore,
  OperatorCommand,
  TestMode,
} from "@yacayo/application";
import { type Db, MongoServerError } from "mongodb";
import type { LoginRequest } from "./business-access.js";

type ChatRecord = {
  _id: string;
  businessId: string;
  mode: TestMode;
  messageKey: string;
  operatorId: string;
  command: OperatorCommand;
  operation?: Operation;
  grantId: string | null;
  status: "queued" | "processing" | "done" | "denied" | "unknown";
  sentAt: Date;
  createdAt: Date;
  updatedAt: Date;
  claimedAt?: Date;
  purgeAt: Date;
};

const CLAIM_MS = 300_000;
const RETENTION_MS = 86_400_000;
const timeoutMS = 2_000;
const writeOptions = { timeoutMS, writeConcern: { w: "majority" as const } };
const commands = new Set([
  "recordatorio",
  "confirmacion",
  "uso",
  "ultima-respuesta",
  "ayuda",
  "salir",
  "operacion",
]);

export async function openOperatorChatStore(
  db: Db,
  businessId: string,
  mode: TestMode,
): Promise<OperatorChatStore> {
  if (!businessId || !["preview", "live"].includes(mode)) {
    throw new Error("Invalid operator chat scope");
  }
  const scope = { businessId, mode };
  const collection = db.collection<ChatRecord>("operator_chat_commands");
  const grants = db.collection<LoginRequest>("business_auth_requests");
  const key = (id: string) => JSON.stringify([businessId, mode, id]);
  await Promise.all([
    collection.createIndex(
      { businessId: 1, mode: 1, messageKey: 1 },
      { unique: true, timeoutMS },
    ),
    collection.createIndex(
      { businessId: 1, mode: 1, status: 1, createdAt: 1, _id: 1 },
      { timeoutMS },
    ),
    collection.createIndex(
      { purgeAt: 1 },
      { expireAfterSeconds: 0, timeoutMS },
    ),
  ]);

  const store: OperatorChatStore = {
    async enqueue(message, now) {
      // Inputs are already signature-checked and pseudonymized by the receiver.
      // Never persist the delivery envelope, raw text, or a browser credential.
      const sentAt = new Date(
        Math.floor(Date.parse(message.sentAt) / 1_000) * 1_000,
      );
      if (
        !message.operatorId ||
        !message.messageKey ||
        !commands.has(message.command) ||
        !Number.isFinite(sentAt.getTime()) ||
        !Number.isFinite(now.getTime())
      )
        throw new Error("Invalid operator command");
      const grant = await grants.findOne(
        {
          ...scope,
          operatorId: message.operatorId,
          status: "active",
          grantId: { $type: "string" },
          // Do not round authentication backwards: an ambiguous same-second
          // message must not gain privileges from a later browser exchange.
          authenticatedAt: { $type: "date", $lte: sentAt },
          sessionExpiresAt: {
            $gt: new Date(Math.max(now.getTime(), sentAt.getTime())),
          },
          purgeAt: { $gt: now },
        },
        {
          sort: { authenticatedAt: -1, _id: 1 },
          projection: { grantId: 1 },
          timeoutMS,
        },
      );
      try {
        await collection.insertOne(
          {
            _id: key(message.messageKey),
            ...scope,
            messageKey: message.messageKey,
            operatorId: message.operatorId,
            command: message.command,
            ...(grant && message.operation
              ? { operation: message.operation }
              : {}),
            grantId: grant?.grantId ?? null,
            status: "queued",
            sentAt,
            createdAt: now,
            updatedAt: now,
            purgeAt: new Date(now.getTime() + RETENTION_MS),
          },
          writeOptions,
        );
        return "queued";
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000)
          return "duplicate";
        throw error;
      }
    },
    async claim(now) {
      const record = await collection.findOneAndUpdate(
        {
          ...scope,
          status: "queued",
          createdAt: { $gt: new Date(now.getTime() - CLAIM_MS), $lte: now },
          sentAt: { $gt: new Date(now.getTime() - CLAIM_MS), $lte: now },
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
      return record
        ? {
            id: record.messageKey,
            operatorId: record.operatorId,
            command: record.command,
            grantId: record.grantId,
            ...(record.operation ? { operation: record.operation } : {}),
          }
        : null;
    },
    async authorized(task, now) {
      if (!task.grantId) return false;
      const record = await collection.findOne(
        {
          ...scope,
          _id: key(task.id),
          status: "processing",
          operatorId: task.operatorId,
          command: task.command,
          grantId: task.grantId,
          claimedAt: { $gt: new Date(now.getTime() - CLAIM_MS), $lte: now },
          purgeAt: { $gt: now },
        },
        { timeoutMS },
      );
      if (!record) return false;
      return (
        (await grants.findOne(
          {
            ...scope,
            status: "active",
            operatorId: task.operatorId,
            grantId: task.grantId,
            authenticatedAt: { $type: "date", $lte: record.sentAt },
            sessionExpiresAt: { $gt: now },
            purgeAt: { $gt: now },
          },
          { projection: { _id: 1 }, timeoutMS },
        )) !== null
      );
    },
    async signOut(task: ChatTask, now) {
      if (!(await store.authorized(task, now))) return;
      await grants.updateMany(
        { ...scope, operatorId: task.operatorId, status: "active" },
        {
          $set: { status: "revoked", revokedAt: now, updatedAt: now },
          $unset: { sessionHash: "", sessionExpiresAt: "" },
        },
        writeOptions,
      );
    },
    async finish(id, status, now) {
      await collection.updateOne(
        { ...scope, _id: key(id), status: "processing" },
        {
          $set: { status, updatedAt: now },
        },
        writeOptions,
      );
    },
  };
  return store;
}
