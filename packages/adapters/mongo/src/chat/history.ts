import {
  CHAT_AGENTS,
  CHAT_RETENTION_DAYS,
  type ChatHistoryStore,
  type ChatMessage,
  InvalidChatCursor,
  type TestMode,
} from "@encorto/application";
import { type Db, MongoServerError, ObjectId } from "mongodb";

// Historial durable del chat (DECISIONS.md, D6): colección `chat_messages`,
// una sola para todos los consultorios del modo; cada consulta lleva
// businessId + mode + operatorId. Solo texto de la conversación
// operadora↔asistente; se borra solo a los CHAT_RETENTION_DAYS (TTL).

type ChatDoc = {
  _id: ObjectId;
  businessId: string;
  mode: TestMode;
  operatorId: string;
  role: ChatMessage["role"];
  channel: ChatMessage["channel"];
  text: string;
  agent?: NonNullable<ChatMessage["agent"]>;
  planId?: string;
  status?: NonNullable<ChatMessage["status"]>;
  clientId?: string;
  at: Date;
  updatedAt: Date;
  purgeAt: Date;
};

/** Tope por mensaje guardado; las respuestas largas se recortan. */
export const CHAT_STORED_CHARS = 8000;
const RETENTION_MS = CHAT_RETENTION_DAYS * 86_400_000;
const writeOptions = { writeConcern: { w: "majority" as const } };
const ROLES = new Set(["operadora", "asistente"]);
const CHANNELS = new Set(["whatsapp", "app"]);
const STATUSES = new Set(["queued", "done", "failed"]);
const AGENTS = new Set<string>(CHAT_AGENTS);

export async function openChatHistoryStore(
  db: Db,
  mode: TestMode,
): Promise<ChatHistoryStore> {
  if (!["preview", "live"].includes(mode))
    throw new Error("Invalid chat history scope");
  const collection = db.collection<ChatDoc>("chat_messages");
  await Promise.all([
    collection.createIndex({ businessId: 1, mode: 1, operatorId: 1, _id: -1 }),
    collection.createIndex(
      { businessId: 1, mode: 1, operatorId: 1, clientId: 1 },
      {
        unique: true,
        partialFilterExpression: { clientId: { $type: "string" } },
      },
    ),
    collection.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
  ]);

  const view = (doc: ChatDoc): ChatMessage => ({
    id: doc._id.toHexString(),
    businessId: doc.businessId,
    operatorId: doc.operatorId,
    role: doc.role,
    channel: doc.channel,
    text: doc.text,
    ...(doc.agent && AGENTS.has(doc.agent) ? { agent: doc.agent } : {}),
    ...(doc.planId ? { planId: doc.planId } : {}),
    ...(doc.status ? { status: doc.status } : {}),
    at: doc.at.toISOString(),
  });

  const docOf = (
    message: Omit<ChatMessage, "id">,
    now: Date,
    clientId?: string,
  ): ChatDoc => {
    const at = new Date(message.at);
    if (
      !message.businessId ||
      !message.operatorId ||
      !ROLES.has(message.role) ||
      !CHANNELS.has(message.channel) ||
      typeof message.text !== "string" ||
      (message.status !== undefined && !STATUSES.has(message.status)) ||
      (message.agent !== undefined &&
        (!AGENTS.has(message.agent) || message.role !== "asistente")) ||
      !Number.isFinite(at.getTime()) ||
      !Number.isFinite(now.getTime())
    )
      throw new Error("Invalid chat message");
    return {
      _id: new ObjectId(),
      businessId: message.businessId,
      mode,
      operatorId: message.operatorId,
      role: message.role,
      channel: message.channel,
      text: message.text.slice(0, CHAT_STORED_CHARS),
      ...(message.agent ? { agent: message.agent } : {}),
      ...(message.planId ? { planId: message.planId } : {}),
      ...(message.status ? { status: message.status } : {}),
      ...(clientId ? { clientId } : {}),
      at,
      updatedAt: now,
      purgeAt: new Date(now.getTime() + RETENTION_MS),
    };
  };

  return {
    async append(message, now) {
      const doc = docOf(message, now);
      await collection.insertOne(doc, writeOptions);
      return view(doc);
    },
    async appendOnce(message, clientId, now) {
      const doc = docOf(message, now, clientId);
      try {
        await collection.insertOne(doc, writeOptions);
        return { message: view(doc), created: true };
      } catch (error) {
        if (!(error instanceof MongoServerError && error.code === 11000))
          throw error;
        const found = await collection.findOne({
          businessId: doc.businessId,
          mode,
          operatorId: doc.operatorId,
          clientId,
        });
        if (!found) throw error;
        return { message: view(found), created: false };
      }
    },
    async setStatus(businessId, id, status, now) {
      if (!ObjectId.isValid(id) || !STATUSES.has(status)) return;
      await collection.updateOne(
        {
          _id: new ObjectId(id),
          businessId,
          mode,
          role: "operadora",
          channel: "app",
        },
        { $set: { status, updatedAt: now } },
        writeOptions,
      );
    },
    async page(businessId, operatorId, { before, limit }) {
      if (before !== undefined && !/^[0-9a-f]{24}$/.test(before))
        throw new InvalidChatCursor();
      const docs = await collection
        .find(
          {
            businessId,
            mode,
            operatorId,
            ...(before ? { _id: { $lt: new ObjectId(before) } } : {}),
          },
          { sort: { _id: -1 }, limit: limit + 1 },
        )
        .toArray();
      const page = docs.slice(0, limit).map(view);
      return {
        messages: page,
        next: docs.length > limit ? (page.at(-1)?.id ?? null) : null,
      };
    },
  };
}
