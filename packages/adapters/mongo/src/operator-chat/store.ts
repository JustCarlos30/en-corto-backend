import {
  type ChatTask,
  type OperatorChatStore,
  type TestMode,
  WA_MESSAGE_ID,
} from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";
import type { LoginRequest } from "../business-access/records.js";
import { ensureChatIndexes } from "./indexes.js";
import {
  type ChatRecord,
  CLAIM_MS,
  commands,
  RETENTION_MS,
  timeoutMS,
  writeOptions,
} from "./records.js";

type PointerRecord = {
  _id: string;
  businessId: string;
  mode: TestMode;
  sentAt: Date;
  purgeAt: Date;
};

// Cola de comandos del operador autorizada por el grant de sesión vigente.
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
  // OPERATOR_WHATSAPP=pointer: cuándo se le contestó «la app está en…» a cada
  // remitente. Solo el id opaco y la hora; se purga sola.
  const pointers = db.collection<PointerRecord>("operator_chat_pointers");
  const key = (id: string) => JSON.stringify([businessId, mode, id]);
  await ensureChatIndexes(collection);
  // El TTL de los avisos se crea al primer uso: solo el worker contesta en
  // `pointer`, así que el api (que también abre este store) no necesita
  // permisos sobre `operator_chat_pointers`.
  let pointerIndex: Promise<unknown> | undefined;
  const pointersReady = () => {
    pointerIndex ??= Promise.resolve()
      .then(() =>
        pointers.createIndex(
          { purgeAt: 1 },
          { expireAfterSeconds: 0, timeoutMS },
        ),
      )
      .catch((error: unknown) => {
        pointerIndex = undefined;
        throw error;
      });
    return pointerIndex;
  };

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
            ...(message.waMessageId && WA_MESSAGE_ID.test(message.waMessageId)
              ? { waMessageId: message.waMessageId }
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
          // Los mensajes de la app los atiende su propio procesador: nunca
          // se contestan por WhatsApp (chat/app-queue.ts).
          channel: { $ne: "app" },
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
            ...(record.waMessageId ? { waMessageId: record.waMessageId } : {}),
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
    async reservePointer(operatorId, now, windowMs) {
      if (!operatorId || !Number.isFinite(now.getTime()) || !(windowMs > 0))
        throw new Error("Invalid pointer reservation");
      await pointersReady();
      try {
        // Sin documento, o con uno viejo: se toma. Con uno reciente el filtro
        // no casa, el upsert choca con el _id y no se contesta otra vez.
        const result = await pointers.updateOne(
          {
            _id: key(`pointer:${operatorId}`),
            sentAt: { $lte: new Date(now.getTime() - windowMs) },
          },
          {
            $set: {
              ...scope,
              sentAt: now,
              purgeAt: new Date(now.getTime() + windowMs),
            },
          },
          { ...writeOptions, upsert: true },
        );
        return result.modifiedCount === 1 || result.upsertedCount === 1;
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000)
          return false;
        throw error;
      }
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
