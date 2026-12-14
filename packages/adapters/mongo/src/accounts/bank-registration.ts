import { randomBytes } from "node:crypto";
import type {
  Account,
  AccountBank,
  BankRegistrationStore,
  TestMode,
} from "@encorto/application";
import type { Db, Filter } from "mongodb";

// Cola del registro de CLABE en pey sobre la colección `accounts` (ADR 0017).
// El reclamo vive dentro de `bank` (`claim`, `claimUntil`). Cuando la API
// cambia la CLABE (PATCH /v1/me) el reclamo se borra y, además, `finishBank`
// filtra por la CLABE y el titular que se registraron: el resultado viejo
// nunca pisa el registro nuevo.

/** `bank` como se guarda: el público más el reclamo del worker. */
export type StoredBank = AccountBank & { claim?: string; claimUntil?: Date };

type Doc = {
  _id: string;
  mode: TestMode;
  status: Account["status"];
  phone: string;
  businessId?: string;
  profile?: Account["profile"];
  bank?: StoredBank;
  createdAt: Date;
};

/** Quita el reclamo antes de exponer `bank` (lo lee GET /v1/me). */
export function publicBank(bank: StoredBank): AccountBank {
  const { claim: _claim, claimUntil: _until, ...rest } = bank;
  return rest;
}

const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };

export async function openBankRegistrationStore(
  db: Db,
  mode: TestMode,
): Promise<BankRegistrationStore> {
  const accounts = db.collection<Doc>("accounts");
  await accounts.createIndex({ mode: 1, status: 1, "bank.status": 1 });
  const due = (now: Date) => ({
    $or: [
      { "bank.nextAt": { $exists: false } },
      { "bank.nextAt": { $lte: now.toISOString() } },
    ],
  });
  const free = (now: Date) => ({
    $or: [
      { "bank.claimUntil": { $exists: false } },
      { "bank.claimUntil": { $lte: now } },
    ],
  });
  return {
    async claimBank(now, leaseMs) {
      const claim = randomBytes(12).toString("hex");
      const claimUntil = new Date(now.getTime() + leaseMs);
      const base = { mode, status: "activa" as const };
      const take = (filter: Filter<Doc>, set: Record<string, unknown> = {}) =>
        accounts.findOneAndUpdate(
          { ...base, ...filter },
          {
            $set: {
              "bank.claim": claim,
              "bank.claimUntil": claimUntil,
              ...set,
            },
          },
          { returnDocument: "after", ...options },
        );
      // 1) Reclamos vencidos a media petición: resultado incierto.
      let stale = true;
      let doc = await take({
        "bank.status": "registrando",
        "bank.claimUntil": { $lte: now },
      });
      // 2) Registros nuevos o en backoff; pasan a `registrando` aquí mismo.
      if (!doc) {
        stale = false;
        doc = await take(
          { "bank.status": "por-registrar", $and: [due(now), free(now)] },
          { "bank.status": "registrando" },
        );
      }
      // 3) Sondeo de cuentas ya registradas en pey.
      doc ??= await take({
        "bank.status": "pendiente",
        $and: [due(now), free(now)],
      });
      if (!doc?.bank) return null;
      return {
        claim,
        stale,
        account: {
          operatorId: doc._id,
          phone: doc.phone,
          status: doc.status,
          ...(doc.businessId ? { businessId: doc.businessId } : {}),
          ...(doc.profile ? { profile: doc.profile } : {}),
          bank: publicBank(doc.bank),
          createdAt: doc.createdAt.toISOString(),
        },
      };
    },
    async finishBank(operatorId, claim, bank, registered) {
      const result = await accounts.updateOne(
        {
          _id: operatorId,
          mode,
          status: "activa",
          "bank.claim": claim,
          // Solo el resultado de la CLABE que se registró (PATCH /v1/me pudo
          // cambiarla a media petición).
          "profile.clabe": registered.clabe,
          "profile.holder": registered.holder,
        },
        { $set: { bank: publicBank(bank) } },
        options,
      );
      return result.matchedCount === 1;
    },
  };
}
