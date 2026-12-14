import type { PaymentStore } from "@encorto/application";
import { options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// «¡Ya cayó!» a la operadora (DECISIONS.md, D7). El aviso recién verificado
// se reclama siempre (el evento y el push no dependen de WhatsApp); el que
// quedó `pending` se reclama cuando su operadora tiene sesión «Entrar» vigente.
export function notificationOperations({
  scope,
  charges,
  grants,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "canNotify" | "notification" | "pendingNotification" | "finishNotification"
> {
  const session = (now: Date) => ({
    ...scope,
    status: "active",
    sessionExpiresAt: { $gt: now },
    purgeAt: { $gt: now },
  });
  const canNotify: PaymentStore["canNotify"] = async (operatorId, now) =>
    !!(await grants.findOne(
      { ...session(now), operatorId },
      { projection: { _id: 1 } },
    ));
  const claim = (filter: Record<string, unknown>) =>
    charges.findOneAndUpdate(
      { ...scope, status: "verified", ...filter },
      { $set: { notification: "sending" } },
      { ...options, returnDocument: "after", includeResultMetadata: false },
    );
  return {
    canNotify,
    async notification() {
      return claim({ notification: "queued" });
    },
    async pendingNotification(now) {
      const open = await grants
        .find(session(now), { projection: { _id: 0, operatorId: 1 } })
        .limit(200)
        .toArray();
      const operatorIds = [
        ...new Set(
          open.flatMap((g) =>
            typeof g.operatorId === "string" ? [g.operatorId] : [],
          ),
        ),
      ];
      if (operatorIds.length === 0) return null;
      return claim({
        notification: "pending",
        operatorId: { $in: operatorIds },
      });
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
