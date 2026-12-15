import {
  type Account,
  type AccountStore,
  NEW_PROSPECTS_DAILY,
  PROSPECT_DAILY_MESSAGES,
  type TestMode,
} from "@encorto/application";
import type { Collection, Db } from "mongodb";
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
  /** Digests de los usuarios de prueba enlazados a esta cuenta (D23). */
  testLoginLinks?: string[];
};
type DailyDoc = { _id: string; count: number; purgeAt: Date };

const options = { writeConcern: { w: "majority" as const } };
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
  ...(doc.platformClabeOwner === true ? { platformClabeOwner: true } : {}),
  createdAt: doc.createdAt.toISOString(),
});

/** Índice único de la CLABE de las cuentas activas (D22). */
export const ACTIVE_CLABE_INDEX = "active_clabe_unique";

/** E11000 de `ACTIVE_CLABE_INDEX`: otra cuenta activa ya tiene esa CLABE. */
export const isClabeTaken = (error: unknown) =>
  (error as { code?: number })?.code === 11000;

/**
 * Una CLABE, una cuenta activa (D22): índice único parcial por modo. Si ya
 * hay CLABEs repetidas en cuentas activas el índice no se puede crear; el
 * arranque sigue (la revisión previa de `clabeInUse` sigue valiendo, sin la
 * garantía contra carreras) y queda una línea en el log sin datos.
 */
export async function ensureActiveClabeIndex(
  accounts: Collection<AccountDoc>,
  log: (line: string) => void = (line) => console.error(line),
) {
  try {
    await accounts.createIndex(
      { mode: 1, "profile.clabe": 1 },
      {
        name: ACTIVE_CLABE_INDEX,
        unique: true,
        partialFilterExpression: {
          status: "activa",
          "profile.clabe": { $type: "string" },
        },
      },
    );
  } catch (error) {
    if (!isClabeTaken(error)) throw error;
    log(
      "accounts: no se creó el índice único de CLABE porque hay cuentas activas con la misma CLABE; la unicidad queda solo con la revisión previa (D22).",
    );
  }
}

export async function openAccountStore(
  db: Db,
  mode: TestMode,
): Promise<AccountStore> {
  const accounts = db.collection<AccountDoc>("accounts");
  const daily = db.collection<DailyDoc>("accounts_daily");
  await Promise.all([
    accounts.createIndex({ mode: 1, status: 1 }),
    daily.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
    ensureActiveClabeIndex(accounts),
  ]);
  const id = (operatorId: string) => ({ _id: operatorId, mode });
  return {
    async touch(operatorId, phone, now) {
      const day = dayOf(now);
      const existing = await accounts.findOne(id(operatorId));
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
      const doc = await accounts.findOne(id(operatorId));
      return doc ? toAccount(doc) : null;
    },
    async active() {
      const docs = await accounts
        .find({ mode, status: "activa" })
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
    async completeSignup(operatorId, profile, businessId, now, bank) {
      try {
        const doc = await accounts.findOneAndUpdate(
          { ...id(operatorId), status: "prospecto" as const },
          {
            $set: {
              status: "activa",
              businessId,
              profile,
              channel: "en-corto",
              bank: bank ?? { status: "por-registrar" },
              updatedAt: now,
            },
            $unset: { draft: "", signup: "", usage: "" },
          },
          { returnDocument: "after", ...options },
        );
        return doc ? toAccount(doc) : null;
      } catch (error) {
        // Otra cuenta activó la misma CLABE entre la revisión y la escritura.
        if (isClabeTaken(error)) return "clabe_taken";
        throw error;
      }
    },
    async clabeInUse(clabe, operatorId) {
      const other = await accounts.findOne(
        {
          mode,
          status: "activa",
          "profile.clabe": clabe,
          _id: { $ne: operatorId },
        },
        { projection: { _id: 1 } },
      );
      return other !== null;
    },
    async setPlatformClabeOwner(operatorId, owner) {
      // Sin cambio, sin escritura (la mayoría de los logins).
      await accounts.updateOne(
        owner
          ? { ...id(operatorId), platformClabeOwner: { $ne: true } }
          : { ...id(operatorId), platformClabeOwner: { $exists: true } },
        owner
          ? { $set: { platformClabeOwner: true } }
          : { $unset: { platformClabeOwner: "" } },
        options,
      );
    },
    async setTestLoginLinks(operatorId, links) {
      const next = [...new Set(links)]
        .filter((l) => /^[a-f0-9]{64}$/.test(l))
        .sort();
      // Sin cambio, sin escritura (la mayoría de los logins).
      await accounts.updateOne(
        next.length > 0
          ? { ...id(operatorId), testLoginLinks: { $ne: next } }
          : { ...id(operatorId), testLoginLinks: { $exists: true } },
        next.length > 0
          ? { $set: { testLoginLinks: next } }
          : { $unset: { testLoginLinks: "" } },
        options,
      );
    },
    async findTestLoginLink(link) {
      if (!/^[a-f0-9]{64}$/.test(link)) return null;
      // Sin índice: pocas cuentas y solo en el login de un usuario de prueba.
      const docs = await accounts
        .find({ mode, status: "activa", testLoginLinks: link })
        .limit(2)
        .toArray();
      const [only] = docs;
      return docs.length === 1 && only ? toAccount(only) : null;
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
        .find({
          mode,
          status: "activa",
          "bank.status": { $in: ["por-registrar", "pendiente"] },
        })
        .limit(50)
        .toArray();
      return docs.map(toAccount);
    },
  };
}
