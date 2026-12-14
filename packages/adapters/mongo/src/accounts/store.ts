import {
  type Account,
  type AccountStore,
  NEW_PROSPECTS_DAILY,
  PROSPECT_DAILY_MESSAGES,
  type TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";
import { publicBank, type StoredBank } from "./bank-registration.js";

// Cuentas de la plataforma (ADR 0017): no van por consultorio, van por número del bot.

type AccountDoc = Omit<Account, "operatorId" | "createdAt" | "bank"> & {
  _id: string;
  /** Incluye el reclamo del worker de registro en pey. */
  bank?: StoredBank;
  mode: TestMode;
  createdAt: Date;
  updatedAt: Date;
  /** Mensajes del prospecto en `usage.day` (AAAA-MM-DD, UTC). */
  usage?: { day: string; count: number };
  /** Enlace del alta web anterior; ya no se escribe, solo se borra al activar. */
  signup?: { tokenHash: string; expiresAt: Date };
};
type DailyDoc = { _id: string; count: number; purgeAt: Date };

const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };
const dayOf = (now: Date) => now.toISOString().slice(0, 10);

const toAccount = (doc: AccountDoc): Account => ({
  operatorId: doc._id,
  phone: doc.phone,
  status: doc.status,
  ...(doc.businessId ? { businessId: doc.businessId } : {}),
  ...(doc.lead ? { lead: doc.lead } : {}),
  ...(doc.draft ? { draft: doc.draft } : {}),
  ...(doc.profile ? { profile: doc.profile } : {}),
  ...(doc.channel ? { channel: doc.channel } : {}),
  ...(doc.bank ? { bank: publicBank(doc.bank) } : {}),
  createdAt: doc.createdAt.toISOString(),
});

export async function openAccountStore(
  db: Db,
  mode: TestMode,
): Promise<AccountStore> {
  const accounts = db.collection<AccountDoc>("accounts");
  const daily = db.collection<DailyDoc>("accounts_daily");
  await Promise.all([
    accounts.createIndex({ mode: 1, status: 1 }),
    daily.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
  const id = (operatorId: string) => ({ _id: operatorId, mode });
  return {
    async touch(operatorId, phone, now) {
      const day = dayOf(now);
      const existing = await accounts.findOne(id(operatorId), {
        timeoutMS: 2000,
      });
      if (!existing) {
        // Tope global de prospectos nuevos por día.
        const gate = await daily.findOneAndUpdate(
          { _id: `${mode}:${day}` },
          {
            $inc: { count: 1 },
            $setOnInsert: { purgeAt: new Date(now.getTime() + 3 * 86_400_000) },
          },
          { upsert: true, returnDocument: "after", ...options },
        );
        if ((gate?.count ?? 0) > NEW_PROSPECTS_DAILY) return "limit";
        await accounts
          .insertOne(
            {
              ...id(operatorId),
              phone,
              status: "prospecto",
              usage: { day, count: 1 },
              createdAt: now,
              updatedAt: now,
            },
            options,
          )
          .catch((error: { code?: number }) => {
            if (error.code !== 11000) throw error;
          });
        return "ok";
      }
      // Las cuentas activas no tienen tope de mensajes.
      if (existing.status === "activa") return "ok";
      const count = existing.usage?.day === day ? existing.usage.count + 1 : 1;
      if (count > PROSPECT_DAILY_MESSAGES) return "limit";
      await accounts.updateOne(
        id(operatorId),
        { $set: { usage: { day, count }, updatedAt: now } },
        options,
      );
      return "ok";
    },
    async get(operatorId) {
      const doc = await accounts.findOne(id(operatorId), { timeoutMS: 2000 });
      return doc ? toAccount(doc) : null;
    },
    async active() {
      const docs = await accounts
        .find({ mode, status: "activa" }, { timeoutMS: 2000 })
        .limit(10_000)
        .toArray();
      return docs.map(toAccount);
    },
    async saveLead(operatorId, lead) {
      const set: Record<string, string> = {};
      if (lead.name) set["lead.name"] = lead.name.slice(0, 60);
      if (lead.clinic) set["lead.clinic"] = lead.clinic.slice(0, 60);
      if (Object.keys(set).length)
        await accounts.updateOne(id(operatorId), { $set: set }, options);
    },
    async saveDraft(operatorId, draft) {
      await accounts.updateOne(
        { ...id(operatorId), status: "prospecto" },
        draft ? { $set: { draft } } : { $unset: { draft: "" } },
        options,
      );
    },
    async completeSignup(operatorId, profile, businessId, now) {
      const doc = await accounts.findOneAndUpdate(
        { ...id(operatorId), status: "prospecto" as const },
        {
          $set: {
            status: "activa",
            businessId,
            profile,
            channel: "en-corto",
            bank: { status: "por-registrar" },
            updatedAt: now,
          },
          $unset: { draft: "", signup: "", usage: "" },
        },
        { returnDocument: "after", ...options },
      );
      return doc ? toAccount(doc) : null;
    },
    async setChannel(operatorId, channel) {
      await accounts.updateOne(
        { ...id(operatorId), status: "activa" },
        { $set: { channel } },
        options,
      );
    },
    async setBank(operatorId, bank) {
      await accounts.updateOne(
        { ...id(operatorId), status: "activa" },
        { $set: { bank } },
        options,
      );
    },
    async pendingBanks() {
      const docs = await accounts
        .find(
          {
            mode,
            status: "activa",
            "bank.status": { $in: ["por-registrar", "pendiente"] },
          },
          { timeoutMS: 2000 },
        )
        .limit(50)
        .toArray();
      return docs.map(toAccount);
    },
  };
}
