import type {
  PatientInbox,
  PatientInboxMessage,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";
import { duplicate, options } from "./payments/documents.js";

// Mensajes de pacientes con una cita abierta: la API los encola y el worker
// los atiende uno a uno. Se borran solos a los 7 días.
type InboxDoc = Omit<PatientInboxMessage, "receivedAt"> & {
  _id: string;
  mode: TestMode;
  status: "queued" | "claimed" | "done";
  receivedAt: Date;
  claimedAt?: Date;
};

export const INBOX_TTL_S = 7 * 24 * 3600;

export async function openPatientInbox(
  db: Db,
  mode: TestMode,
): Promise<PatientInbox> {
  const inbox = db.collection<InboxDoc>("patient_inbox");
  await Promise.all([
    inbox.createIndex({ mode: 1, status: 1, receivedAt: 1 }),
    inbox.createIndex({ receivedAt: 1 }, { expireAfterSeconds: INBOX_TTL_S }),
  ]);
  return {
    async enqueue(message, now) {
      try {
        await inbox.insertOne(
          {
            ...message,
            _id: JSON.stringify([mode, message.id]),
            mode,
            status: "queued",
            receivedAt: now,
          },
          options,
        );
        return "queued";
      } catch (error) {
        if (duplicate(error)) return "duplicate";
        throw error;
      }
    },
    async claim(now) {
      // Un mensaje reclamado hace más de 2 min (worker caído) se reintenta.
      const stale = new Date(now.getTime() - 120_000);
      const doc = await inbox.findOneAndUpdate(
        {
          mode,
          $or: [
            { status: "queued" },
            { status: "claimed", claimedAt: { $lt: stale } },
          ],
        },
        { $set: { status: "claimed", claimedAt: now } },
        {
          ...options,
          sort: { receivedAt: 1 },
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
      if (!doc) return null;
      return {
        id: doc.id,
        businessId: doc.businessId,
        phone: doc.phone,
        input: doc.input,
        receivedAt: doc.receivedAt.toISOString(),
      };
    },
    async finish(id) {
      await inbox.updateOne(
        { _id: JSON.stringify([mode, id]) },
        { $set: { status: "done" } },
        options,
      );
    },
  };
}
