import {
  type AppChatQueue,
  appChatTaskId,
  type TestMode,
} from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";
import { ensureChatIndexes } from "../operator-chat/indexes.js";
import {
  type ChatRecord,
  CLAIM_MS,
  RETENTION_MS,
  writeOptions,
} from "../operator-chat/records.js";

// Mensajes de la app en la cola del chat (`operator_chat_commands`, canal
// `app`), en el ámbito de la plataforma como los de WhatsApp. El procesador
// de WhatsApp los excluye (`channel: { $ne: "app" }`): nunca se contestan
// por WhatsApp ni se autorizan con un «Entrar».
type AppRecord = ChatRecord & {
  channel: "app";
  /** Consultorio de la operadora (el del registro al encolar). */
  tenantId: string;
  appSessionId?: string;
  historyId: string;
  text: string;
};

export async function openAppChatQueue(
  db: Db,
  businessId: string,
  mode: TestMode,
): Promise<AppChatQueue> {
  if (!businessId || !["preview", "live"].includes(mode))
    throw new Error("Invalid app chat scope");
  const scope = { businessId, mode };
  const collection = db.collection<ChatRecord>("operator_chat_commands");
  const records = db.collection<AppRecord>("operator_chat_commands");
  const key = (id: string) => JSON.stringify([businessId, mode, id]);
  await ensureChatIndexes(collection);
  return {
    async enqueue(task, now) {
      if (
        !task.businessId ||
        !task.operatorId ||
        !task.historyId ||
        typeof task.text !== "string" ||
        !Number.isFinite(now.getTime())
      )
        throw new Error("Invalid app chat message");
      const messageKey = appChatTaskId(task.historyId);
      try {
        await records.insertOne(
          {
            _id: key(messageKey),
            ...scope,
            messageKey,
            operatorId: task.operatorId,
            command: "operacion",
            channel: "app",
            grantId: null,
            tenantId: task.businessId,
            ...(task.sessionId ? { appSessionId: task.sessionId } : {}),
            historyId: task.historyId,
            text: task.text,
            status: "queued",
            sentAt: now,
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
      const record = await records.findOneAndUpdate(
        {
          ...scope,
          channel: "app",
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
      return record
        ? {
            id: record.messageKey,
            businessId: record.tenantId,
            operatorId: record.operatorId,
            ...(record.appSessionId ? { sessionId: record.appSessionId } : {}),
            historyId: record.historyId,
            text: record.text,
          }
        : null;
    },
    async finish(id, status, now) {
      await records.updateOne(
        { ...scope, _id: key(id), channel: "app", status: "processing" },
        { $set: { status, updatedAt: now } },
        writeOptions,
      );
    },
  };
}
