import type {
  AppEvent,
  AppEventType,
  EventOutbox,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";

// Outbox de eventos de la app (DECISIONS.md, D4). Colección global
// `app_events` (todos los consultorios, separada por modo) con un `seq`
// creciente de un contador (`findOneAndUpdate` + `$inc`), no el ObjectId: el
// sondeador del api lee por `{ seq: { $gt } }`. TTL de 7 días.
// El evento lleva solo IDs y estados; nada de teléfonos ni CLABE.

export const APP_EVENTS_TTL_SECONDS = 7 * 24 * 3600;
/** Un push de hace más de esto ya no sirve: no se reclama. */
export const PUSH_MAX_AGE_MS = 15 * 60_000;

type EventDoc = {
  mode: TestMode;
  seq: number;
  businessId: string;
  operatorId?: string;
  type: AppEventType;
  data: Record<string, unknown>;
  at: string;
  /** Para el TTL. */
  createdAt: Date;
  push: "pending" | "claimed";
  pushedAt?: Date;
};
type CounterDoc = { _id: string; seq: number };

const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };
const cursorOf = (seq: number) => String(seq).padStart(12, "0");
const seqOf = (cursor: string): number | null =>
  /^\d{1,15}$/.test(cursor) ? Number(cursor) : null;

const toEvent = (doc: EventDoc): AppEvent =>
  ({
    id: cursorOf(doc.seq),
    businessId: doc.businessId,
    ...(doc.operatorId ? { operatorId: doc.operatorId } : {}),
    type: doc.type,
    at: doc.at,
    data: doc.data,
  }) as AppEvent;

export async function openEventOutbox(
  db: Db,
  mode: TestMode,
): Promise<EventOutbox> {
  const events = db.collection<EventDoc>("app_events");
  const counters = db.collection<CounterDoc>("app_counters");
  await Promise.all([
    events.createIndex({ mode: 1, seq: 1 }, { unique: true }),
    events.createIndex({ mode: 1, businessId: 1, seq: 1 }),
    events.createIndex(
      { mode: 1, push: 1, seq: 1 },
      { partialFilterExpression: { push: "pending" } },
    ),
    events.createIndex(
      { createdAt: 1 },
      { expireAfterSeconds: APP_EVENTS_TTL_SECONDS },
    ),
  ]);
  const counterId = `app_events:${mode}`;
  const head = async () =>
    (await counters.findOne({ _id: counterId }, { timeoutMS: 2000 }))?.seq ?? 0;
  return {
    async publish(event, now) {
      const counter = await counters.findOneAndUpdate(
        { _id: counterId },
        { $inc: { seq: 1 } },
        {
          ...options,
          upsert: true,
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
      if (!counter) throw new Error("Event counter unavailable");
      const doc: EventDoc = {
        mode,
        seq: counter.seq,
        businessId: event.businessId,
        ...(event.operatorId ? { operatorId: event.operatorId } : {}),
        type: event.type,
        data: { ...event.data },
        at: now.toISOString(),
        createdAt: now,
        push: "pending",
      };
      await events.insertOne(doc, options);
      return toEvent(doc);
    },
    async since(businessId, operatorId, cursor, limit) {
      const last = await head();
      if (cursor === null) return { events: [], cursor: cursorOf(last) };
      const after = seqOf(cursor);
      // Cursor que no emitimos (o de otro modo): reset.
      if (after === null || after > last)
        return { events: [], cursor: cursorOf(last), reset: true };
      const oldest = await events.findOne(
        { mode },
        { sort: { seq: 1 }, projection: { seq: 1 }, timeoutMS: 2000 },
      );
      // Lo que había entre el cursor y lo más viejo ya venció (TTL).
      if (oldest ? after < oldest.seq - 1 : after < last)
        return { events: [], cursor: cursorOf(last), reset: true };
      const docs = await events
        .find(
          {
            mode,
            businessId,
            seq: { $gt: after },
            $or: [{ operatorId: { $exists: false } }, { operatorId }],
          },
          { timeoutMS: 2000 },
        )
        .sort({ seq: 1 })
        .limit(Math.max(1, limit))
        .toArray();
      const page = docs.map(toEvent);
      return { events: page, cursor: page.at(-1)?.id ?? cursor };
    },
    async tail(cursor, limit) {
      const after = cursor === null ? null : seqOf(cursor);
      if (after === null) return { events: [], cursor: cursorOf(await head()) };
      const docs = await events
        .find({ mode, seq: { $gt: after } }, { timeoutMS: 2000 })
        .sort({ seq: 1 })
        .limit(Math.max(1, limit))
        .toArray();
      const page = docs.map(toEvent);
      return { events: page, cursor: page.at(-1)?.id ?? cursorOf(after) };
    },
    async claimForPush(now, limit) {
      const claimed: AppEvent[] = [];
      const fresh = new Date(now.getTime() - PUSH_MAX_AGE_MS);
      for (let i = 0; i < limit; i++) {
        const doc = await events.findOneAndUpdate(
          { mode, push: "pending", createdAt: { $gte: fresh } },
          { $set: { push: "claimed", pushedAt: now } },
          {
            ...options,
            sort: { seq: 1 },
            returnDocument: "after",
            includeResultMetadata: false,
          },
        );
        if (!doc) break;
        claimed.push(toEvent(doc));
      }
      return claimed;
    },
  };
}
