import type { PaymentStore } from "@encorto/application";
import { duplicate, options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Evidencia CEP: adjunto único por hash del contenido firmado (CDA). Sin
// entrada en producción; ver `PaymentStore.attachEvidence`.
export function evidenceOperations({
  scope,
  charges,
  key,
}: PaymentContext): Pick<PaymentStore, "attachEvidence"> {
  return {
    async attachEvidence(id, evidence) {
      try {
        const result = await charges.updateOne(
          {
            _id: key(id),
            ...scope,
            status: "verified",
            evidenceKey: { $exists: false },
          },
          { $set: { evidence, evidenceKey: evidence.cdaSha256 } },
          options,
        );
        return result.modifiedCount === 1 ? "attached" : "unavailable";
      } catch (error) {
        if (duplicate(error)) return "duplicate";
        throw error;
      }
    },
  };
}
