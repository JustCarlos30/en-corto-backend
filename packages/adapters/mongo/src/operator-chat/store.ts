import {
  type OperatorChatStore,
  type TestMode,
  WA_MESSAGE_ID,
} from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";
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

// Cola de mensajes al WhatsApp del consultorio de operadoras y números sin
// cita (D16): solo quién y cuándo; el worker contesta dónde está la app. Nada
// de lo que llega aquí se ejecuta, así que no hay grant de sesión.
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
  // Cuándo se le contestó «la app está en…» a cada
  // remitente. Solo el id opaco y la hora; se purga sola.
  const pointers = db.collection<PointerRecord>("operator_chat_pointers");
  const key = (id: string) => JSON.stringify([businessId, mode, id]);
  await ensureChatIndexes(collection);
  // El TTL de los avisos se crea al primer uso: solo el worker contesta,
  // así que el api (que también abre este store) no necesita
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
      try {
        await collection.insertOne(
          {
            _id: key(message.messageKey),
            ...scope,
            messageKey: message.messageKey,
            operatorId: message.operatorId,
            command: message.command,
            ...(message.waMessageId && WA_MESSAGE_ID.test(message.waMessageId)
              ? { waMessageId: message.waMessageId }
              : {}),
            // Lo de WhatsApp nunca se ejecuta: ni operación ni grant.
            grantId: null,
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
