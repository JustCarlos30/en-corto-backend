import type { PaymentStore } from "@encorto/application";
import { duplicate, options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Evidencia CEP: evento que respalda el cobro y adjunto único por hash del CDA.
export function evidenceOperations({
  scope,
  charges,
  events,
  key,
}: PaymentContext): Pick<PaymentStore, "evidenceEvent" | "attachEvidence"> {
  return {
    async evidenceEvent(id) {
      const charge = await charges.findOne({ _id: key(id), ...scope });
      return charge?.status === "verified" && charge.transactionId
        ? events.findOne({
            ...scope,
            transactionId: charge.transactionId,
            status: "done",
          })
        : null;
    },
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
