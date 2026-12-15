import type { PaymentStore } from "@encorto/application";
import { options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// «¡Ya cayó!» a la operadora (DECISIONS.md, D7). El aviso recién verificado
// se reclama siempre (el evento y el push no dependen de WhatsApp ni de una
// sesión). El que quedó `pending` también, sin pedir sesión: ya tuvo su evento
// y solo se cierra (la sesión solo servía para el texto libre por WhatsApp).
export function notificationOperations({
  scope,
  charges,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "notification" | "pendingNotification" | "finishNotification"
> {
  const claim = (filter: Record<string, unknown>) =>
    charges.findOneAndUpdate(
      { ...scope, status: "verified", ...filter },
      { $set: { notification: "sending" } },
      { ...options, returnDocument: "after", includeResultMetadata: false },
    );
  return {
    async notification() {
      return claim({ notification: "queued" });
    },
    async pendingNotification() {
      return claim({ notification: "pending" });
    },
    async finishNotification(id, status) {
      await charges.updateOne(
        { _id: key(id), ...scope, notification: "sending" },
        { $set: { notification: status } },
        options,
      );
    },
  };
}
