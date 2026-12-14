import type {
  DirectoryPatient,
  PatientDirectory,
  PaymentHistory,
  VerifiedPayment,
} from "@encorto/application";
import { type Db, type Filter, ObjectId } from "mongodb";
import type { ChargeDoc, PatientDoc, Scope } from "./documents.js";
import { normalize } from "./documents.js";
import { paymentCollections } from "./indexes.js";

// Lecturas de la API v1: pacientes con id opaco y pagos verificados.

const read = { timeoutMS: 2000 };
const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const toPatient = (d: PatientDoc & { publicId: string }): DirectoryPatient => ({
  id: d.publicId,
  alias: d.alias,
  phone: d.phone,
  consent: d.consent,
  reminders: d.reminders,
});

/** Filtro de búsqueda: dígitos → teléfono (contiene); texto → palabras del nombre. */
function search(q: string | undefined): Filter<PatientDoc> {
  if (!q) return {};
  const compact = q.replace(/[\s()+-]/g, "");
  if (/^\d+$/.test(compact)) {
    // +52 / 521 se quitan como en el panel; menos de 10 dígitos busca dentro.
    const local = compact.replace(/^52(1)?(?=\d{10}$)/, "");
    return local.length === 10
      ? { phone: local }
      : { phone: { $regex: escapeRegex(local) } };
  }
  const words = normalize(q).split(/\s+/).filter(Boolean).map(escapeRegex);
  return words.length
    ? { $and: words.map((w) => ({ aliasKey: { $regex: `(^|\\s)${w}` } })) }
    : {};
}

export async function openPatientDirectory(
  db: Db,
  scope: Scope,
): Promise<PatientDirectory> {
  const { patients, charges } = paymentCollections(db, scope);
  await Promise.all([
    patients.createIndex(
      { businessId: 1, mode: 1, publicId: 1 },
      {
        unique: true,
        partialFilterExpression: { publicId: { $type: "string" } },
      },
    ),
    patients.createIndex({ businessId: 1, mode: 1, aliasKey: 1, publicId: 1 }),
    charges.createIndex({
      businessId: 1,
      mode: 1,
      "patient.phone": 1,
      appointmentAt: -1,
    }),
  ]);
  // Pacientes guardados antes del id opaco: se les asigna uno, una vez por
  // proceso (las altas nuevas ya lo traen desde `savePatient`).
  let backfilled: Promise<void> | undefined;
  const backfill = () => {
    backfilled ??= (async () => {
      const missing = await patients
        .find(
          { ...scope, publicId: { $exists: false } },
          { projection: { _id: 1 }, ...read },
        )
        .limit(5000)
        .toArray();
      if (missing.length === 0) return;
      await patients.bulkWrite(
        missing.map((d) => ({
          updateOne: {
            filter: { _id: d._id, ...scope, publicId: { $exists: false } },
            update: { $set: { publicId: new ObjectId().toHexString() } },
          },
        })),
        { ordered: false, writeConcern: { w: "majority" }, timeoutMS: 5000 },
      );
    })().catch((error: unknown) => {
      backfilled = undefined;
      throw error;
    });
    return backfilled;
  };
  const withId = { publicId: { $type: "string" as const } };
  return {
    async page({ q, after, limit }) {
      await backfill();
      let range: Filter<PatientDoc> = {};
      if (after) {
        const last = await patients.findOne(
          { ...scope, publicId: after },
          { projection: { aliasKey: 1, publicId: 1 }, ...read },
        );
        if (!last) return null;
        range = {
          $or: [
            { aliasKey: { $gt: last.aliasKey } },
            { aliasKey: last.aliasKey, publicId: { $gt: after } },
          ],
        };
      }
      const docs = (await patients
        .find({ $and: [{ ...scope, ...withId }, search(q), range] }, read)
        .sort({ aliasKey: 1, publicId: 1 })
        .limit(limit + 1)
        .toArray()) as (PatientDoc & { publicId: string })[];
      const items = docs.slice(0, limit).map(toPatient);
      return {
        items,
        next: docs.length > limit ? (items.at(-1)?.id ?? null) : null,
      };
    },
    async byId(id) {
      const doc = await patients.findOne({ ...scope, publicId: id }, read);
      return doc?.publicId
        ? toPatient(doc as PatientDoc & { publicId: string })
        : null;
    },
    async idsByPhone(phones) {
      const ids = new Map<string, string>();
      if (phones.length === 0) return ids;
      await backfill();
      const docs = await patients
        .find(
          { ...scope, ...withId, phone: { $in: [...phones].slice(0, 500) } },
          { projection: { _id: 0, phone: 1, publicId: 1 }, ...read },
        )
        .toArray();
      for (const d of docs) if (d.publicId) ids.set(d.phone, d.publicId);
      return ids;
    },
    async history(phone, limit) {
      const own = { ...scope, "patient.phone": phone };
      const [list, verifiedPayments, missed] = await Promise.all([
        charges
          .find(own, read)
          .sort({ appointmentAt: -1, _id: 1 })
          .limit(limit)
          .toArray(),
        charges.countDocuments({ ...own, status: "verified" }, read),
        charges.countDocuments({ ...own, attendance: "missed" }, read),
      ]);
      return {
        charges: list.map(
          ({
            _id,
            businessId,
            mode,
            transactionKey,
            nextCheck,
            evidenceKey,
            ...c
          }) => c,
        ),
        verifiedPayments,
        missed,
      };
    },
  };
}

export async function openPaymentHistory(
  db: Db,
  scope: Scope,
): Promise<PaymentHistory> {
  const { charges } = paymentCollections(db, scope);
  await charges.createIndex({
    businessId: 1,
    mode: 1,
    status: 1,
    verifiedAt: -1,
    id: -1,
  });
  return {
    async verified({ from, to, before, limit }) {
      const at: Record<string, string> = { $type: "string" };
      if (from) at.$gte = from;
      if (to) at.$lt = to;
      const filter: Filter<ChargeDoc> = {
        ...scope,
        status: "verified",
        verifiedAt: at,
        ...(before
          ? {
              $or: [
                { verifiedAt: { $lt: before.verifiedAt } },
                { verifiedAt: before.verifiedAt, id: { $lt: before.chargeId } },
              ],
            }
          : {}),
      };
      const docs = await charges
        .find(filter, {
          projection: {
            _id: 0,
            id: 1,
            "patient.alias": 1,
            amountMinor: 1,
            concept: 1,
            verifiedAt: 1,
            evidence: 1,
          },
          ...read,
        })
        .sort({ verifiedAt: -1, id: -1 })
        .limit(limit)
        .toArray();
      return docs.map(
        (d): VerifiedPayment => ({
          chargeId: d.id,
          alias: d.patient.alias,
          amountMinor: d.amountMinor,
          concept: d.concept,
          verifiedAt: d.verifiedAt as string,
          ...(d.evidence
            ? {
                evidence: {
                  sha256: d.evidence.sha256,
                  checkedAt: d.evidence.checkedAt,
                },
              }
            : {}),
        }),
      );
    },
  };
}
