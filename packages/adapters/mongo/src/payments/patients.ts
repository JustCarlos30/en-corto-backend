import type { PaymentStore } from "@yacayo/application";
import { normalize, options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Alta, búsqueda y baja de consentimiento de pacientes.
export function patientOperations({
  scope,
  patients,
  key,
}: PaymentContext): Pick<PaymentStore, "savePatient" | "patients" | "optOut"> {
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
        },
        { ...options, upsert: true },
      );
    },
    async patients(query) {
      return patients
        .find({
          ...scope,
          ...(/^\d{10}$/.test(query)
            ? { phone: query }
            : { aliasKey: normalize(query) }),
        })
        .limit(21)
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
