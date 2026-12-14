import type { PaymentStore } from "@encorto/application";
import { ObjectId } from "mongodb";
import { normalize, options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Alta, búsqueda y baja de consentimiento de pacientes.
export function patientOperations({
  scope,
  patients,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "savePatient" | "patients" | "allPatients" | "optOut"
> {
  return {
    async savePatient(patient, operatorId, now) {
      if (
        !/^\d{10}$/.test(patient.phone) ||
        !patient.alias ||
        patient.alias.length > 80
      )
        throw new Error("Invalid patient");
      await patients.updateOne(
        { _id: key(patient.phone), ...scope },
        {
          $set: {
            ...patient,
            ...scope,
            aliasKey: normalize(patient.alias),
            operatorId,
            updatedAt: now,
          },
          // Id opaco para la API v1, fijo desde el alta.
          $setOnInsert: { publicId: new ObjectId().toHexString() },
        },
        { ...options, upsert: true },
      );
    },
    async patients(query) {
      if (/^\d{10}$/.test(query))
        return patients
          .find({ ...scope, phone: query })
          .limit(21)
          .toArray();
      const key = normalize(query);
      const exact = await patients
        .find({ ...scope, aliasKey: key })
        .limit(21)
        .toArray();
      if (exact.length > 0 || !key) return exact;
      // «Carla» encuentra a «Carla Lizbeth García»: cada palabra al inicio de una palabra.
      const words = key
        .split(/\s+/)
        .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      return patients
        .find({
          ...scope,
          $and: words.map((w) => ({ aliasKey: { $regex: `(^|\\s)${w}` } })),
        })
        .limit(21)
        .toArray();
    },
    async allPatients(limit) {
      return patients
        .find(scope, {
          projection: { _id: 0, alias: 1, phone: 1, consent: 1, reminders: 1 },
        })
        .sort({ aliasKey: 1 })
        .limit(Math.min(Math.max(1, limit), 1000))
        .toArray();
    },
    async optOut(phone, now) {
      await patients.updateOne(
        { ...scope, phone },
        { $set: { consent: false, reminders: false, updatedAt: now } },
        options,
      );
    },
  };
}
