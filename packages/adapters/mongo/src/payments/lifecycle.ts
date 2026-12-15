import type { PaymentStore } from "@encorto/application";
import { options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Ciclo de vida del cargo tras aprobarlo: alta en el proveedor, cobro y expiración.
export function lifecycleOperations({
  scope,
  charges,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "creationResult" | "settle" | "expiring" | "expire"
> {
  return {
    async creationResult(id, result, now) {
      await charges.updateOne(
        { _id: key(id), ...scope, status: "sending" },
        {
          $set:
            result.status === "accepted" && "qrId" in result
              ? {
                  // QR: la transacción existe hasta que el paciente paga.
                  status: "pending",
                  codiId: result.qrId,
                  nextCheck: new Date(now.getTime() + 660_000),
                }
              : result.status === "accepted"
                ? {
                    status: "pending",
                    transactionId: result.transactionId,
                    transactionKey: result.transactionId,
                    codiId: result.codiId,
                    nextCheck: new Date(now.getTime() + 660_000),
                  }
                : { status: result.status },
        },
        options,
      );
    },
    async settle(charge, event, now) {
      return (
        (
          await charges.updateOne(
            {
              _id: key(charge.id),
              ...scope,
              approvedAt: { $type: "string" },
              $or: [
                {
                  status: { $in: ["sending", "pending", "unknown", "expired"] },
                  $or: [
                    { transactionId: event.transactionId },
                    { transactionId: { $exists: false } },
                  ],
                },
                // Cancelado con cobro CoDi ya creado (D24): un pago real cuenta.
                { status: "cancelled", transactionId: event.transactionId },
              ],
            },
            {
              $set: {
                status: "verified",
                transactionId: event.transactionId,
                transactionKey: event.transactionId,
                verifiedAt: now.toISOString(),
                notification: "queued",
              },
            },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async expiring(now) {
      const result = await charges
        .find({
          ...scope,
          status: "pending",
          expiresAt: { $lt: new Date(now.getTime() - 60_000).toISOString() },
          nextCheck: { $lte: now },
        })
        .limit(10)
        .toArray();
      for (const charge of result)
        await charges.updateOne(
          { _id: charge._id, ...scope },
          { $set: { nextCheck: new Date(now.getTime() + 60_000) } },
          options,
        );
      return result;
    },
    async expire(id, now) {
      await charges.updateOne(
        {
          _id: key(id),
          ...scope,
          status: "pending",
          expiresAt: { $lt: now.toISOString() },
        },
        { $set: { status: "expired" } },
        options,
      );
    },
  };
}
