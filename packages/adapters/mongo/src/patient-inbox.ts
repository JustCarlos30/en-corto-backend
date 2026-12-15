import type {
  PatientInbox,
  PatientInboxMessage,
  PatientWindow,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";
import { duplicate, options } from "./payments/documents.js";

// Mensajes de pacientes con una cita abierta: la API los encola y el worker
// los atiende uno a uno. De un paciente del consultorio sin cita abierta solo
// se guarda la hora (ya atendido y sin texto): abre la ventana de 24 h y nadie
// le contesta. Se borran solos a los 7 días.
type InboxDoc = Omit<PatientInboxMessage, "receivedAt" | "input"> & {
  input?: PatientInboxMessage["input"];
  _id: string;
  mode: TestMode;
  status: "queued" | "claimed" | "done";
  receivedAt: Date;
  claimedAt?: Date;
};

const INBOX_TTL_S = 7 * 24 * 3600;
/** Acuse de leído de un mensaje que solo abrió la ventana: hasta 10 min. */
const READ_RECEIPT_MS = 10 * 60_000;

/**
 * Ventana de WhatsApp con los pacientes de un consultorio: el último mensaje
 * entrante que la API guardó para ese teléfono y consultorio (pasos `Mensaje`
 * de un plan). Solo lectura; el TTL de 7 días cubre de sobra las 24 h.
 */
export async function openPatientWindow(
  db: Db,
  mode: TestMode,
  businessId: string,
): Promise<PatientWindow> {
  const inbox = db.collection<InboxDoc>("patient_inbox");
  await inbox.createIndex({ mode: 1, businessId: 1, phone: 1, receivedAt: -1 });
  return {
    async lastInbound(phone) {
      if (!/^\d{10}$/.test(phone)) return null;
      const doc = await inbox.findOne(
        { mode, businessId, phone },
        { sort: { receivedAt: -1 }, projection: { _id: 0, receivedAt: 1 } },
      );
      return doc?.receivedAt ?? null;
    },
  };
}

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
    async recordInbound(message, now) {
      try {
        await inbox.insertOne(
          {
            id: message.id,
            businessId: message.businessId,
            phone: message.phone,
            // Falta marcarlo como leído (D28): lo toma claimReadReceipt.
            ...(message.waMessageId
              ? { waMessageId: message.waMessageId }
              : {}),
            _id: JSON.stringify([mode, message.id]),
            mode,
            status: "done",
            receivedAt: now,
          },
          options,
        );
        return "recorded";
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
      if (!doc?.input) return null;
      return {
        id: doc.id,
        businessId: doc.businessId,
        phone: doc.phone,
        input: doc.input,
        receivedAt: doc.receivedAt.toISOString(),
        ...(doc.waMessageId ? { waMessageId: doc.waMessageId } : {}),
      };
    },
    async claimReadReceipt(now) {
      // Solo los recientes (el acuse de hace más de 10 min ya no sirve) y una
      // sola vez: quitar el id es el reclamo. Usa el índice
      // { mode, status, receivedAt }.
      const doc = await inbox.findOneAndUpdate(
        {
          mode,
          status: "done",
          receivedAt: { $gte: new Date(now.getTime() - READ_RECEIPT_MS) },
          waMessageId: { $exists: true },
        },
        { $unset: { waMessageId: "" } },
        {
          ...options,
          sort: { receivedAt: 1 },
          returnDocument: "before",
          includeResultMetadata: false,
        },
      );
      if (!doc?.waMessageId) return null;
      return {
        businessId: doc.businessId,
        phone: doc.phone,
        waMessageId: doc.waMessageId,
      };
    },
    async finish(id) {
      await inbox.updateOne(
        { _id: JSON.stringify([mode, id]) },
        // Sin el id: ya se marcó como leído al atenderlo (D28).
        { $set: { status: "done" }, $unset: { waMessageId: "" } },
        options,
      );
    },
  };
}
