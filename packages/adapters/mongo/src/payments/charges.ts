import { CANCELLABLE_STATUSES, type PaymentStore } from "@encorto/application";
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
      // appointmentAt es ISO con la zona de la cita: el prefijo AAAA-MM-DD es
      // el día local, así que el rango es por texto.
      const day = filter.day
        ? { $gte: filter.day, $lt: `${filter.day}\uffff` }
        : undefined;
      const range =
        filter.from || filter.to
          ? {
              ...(filter.from ? { $gte: filter.from } : {}),
              ...(filter.to ? { $lt: `${filter.to}\uffff` } : {}),
            }
          : undefined;
      const after = filter.after
        ? {
            $or: [
              { appointmentAt: { $lt: filter.after.appointmentAt } },
              {
                appointmentAt: filter.after.appointmentAt,
                _id: { $gt: key(filter.after.id) },
              },
            ],
          }
        : {};
      return charges
        .find({
          $and: [
            {
              ...scope,
              ...(filter.phone ? { "patient.phone": filter.phone } : {}),
              ...(filter.status ? { status: filter.status } : {}),
            },
            day ? { appointmentAt: day } : {},
            range ? { appointmentAt: range } : {},
            after,
          ],
        })
        .sort({ appointmentAt: -1, _id: 1 })
        .limit(Math.max(1, Math.min(filter.limit ?? 100, 201)))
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
      // Una sola escritura: el cobro queda cancelado y, si tenía
      // conversación con el cliente, se cierra sin invitación pendiente (D24).
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              operatorId,
              status: { $in: [...CANCELLABLE_STATUSES] },
            },
            [
              {
                $set: {
                  status: "cancelled",
                  attendance: "cancelled",
                  flow: {
                    $cond: [
                      { $eq: [{ $type: "$flow" }, "object"] },
                      { $mergeObjects: ["$flow", { step: "closed" }] },
                      "$$REMOVE",
                    ],
                  },
                },
              },
              { $unset: ["flow.offerPending", "flow.slots"] },
            ],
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
