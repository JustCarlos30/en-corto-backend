import type { PaymentStore } from "@encorto/application";
import { options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Aviso de pago verificado al operador, solo con sesión de negocio vigente.
export function notificationOperations({
  scope,
  charges,
  grants,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "canNotify" | "notification" | "finishNotification"
> {
  const canNotify: PaymentStore["canNotify"] = async (operatorId, now) =>
    !!(await grants.findOne(
      {
        ...scope,
        operatorId,
        status: "active",
        sessionExpiresAt: { $gt: now },
        purgeAt: { $gt: now },
      },
      { projection: { _id: 1 } },
    ));
  return {
    canNotify,
    async notification(now) {
      const candidates = await charges
        .find({ ...scope, status: "verified", notification: "queued" })
        .limit(20)
        .toArray();
      for (const charge of candidates) {
        if (!(await canNotify(charge.operatorId, now))) continue;
        const result = await charges.findOneAndUpdate(
          { _id: charge._id, ...scope, notification: "queued" },
          { $set: { notification: "sending" } },
          { ...options, returnDocument: "after", includeResultMetadata: false },
        );
        if (result) return result;
      }
      return null;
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
