import type { PaymentStore } from "@encorto/application";
import { duplicate, options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Borradores de cargo: alta idempotente, consulta, aprobación y cancelación.
export function chargeOperations({
  scope,
  charges,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "draft" | "get" | "list" | "approve" | "cancel" | "attendance"
> {
  return {
    async draft(charge) {
      try {
        await charges.insertOne(
          { ...charge, ...scope, _id: key(charge.id) },
          options,
        );
      } catch (error) {
        if (!duplicate(error)) throw error;
      }
    },
    async get(id) {
      return charges.findOne({ _id: key(id), ...scope });
    },
    async list(filter) {
      return charges
        .find({
          ...scope,
          ...(filter.day
            ? {
                appointmentAt: { $gte: filter.day, $lt: `${filter.day}￿` },
              }
            : {}),
          ...(filter.phone ? { "patient.phone": filter.phone } : {}),
        })
        .sort({ appointmentAt: -1, _id: 1 })
        .limit(100)
        .toArray();
    },
    async approve(id, operatorId, now) {
      return charges.findOneAndUpdate(
        {
          _id: key(id),
          ...scope,
          operatorId,
          status: "draft",
          draftExpiresAt: { $gt: now.toISOString() },
        },
        {
          $set: {
            status: "sending",
            approvedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 600_000).toISOString(),
          },
        },
        { ...options, returnDocument: "after", includeResultMetadata: false },
      );
    },
    async cancel(id, operatorId) {
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope, operatorId, status: "draft" },
            { $set: { status: "cancelled", attendance: "cancelled" } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async attendance(id, value) {
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope },
            { $set: { attendance: value } },
            options,
          )
        ).matchedCount === 1
      );
    },
  };
}
