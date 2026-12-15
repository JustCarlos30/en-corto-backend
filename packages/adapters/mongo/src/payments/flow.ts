import {
  OPERATOR_MOVE_STATUSES,
  type PaymentStore,
} from "@encorto/application";
import { options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Flujo de cita del paciente: oferta, pasos con CAS, pago, cambio de horario
// y recordatorio de asistencia. Cada cambio exige el estado esperado.
const after = {
  ...options,
  returnDocument: "after" as const,
  includeResultMetadata: false as const,
};

/** Pasos en los que la conversación sigue abierta. */
export const OPEN_STEPS = { $nin: ["closed"] };

export function flowOperations({
  scope,
  charges,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  | "offer"
  | "markOfferPending"
  | "pendingOffers"
  | "activeFlow"
  | "advanceFlow"
  | "startPayment"
  | "reschedule"
  | "moveByOperator"
  | "confirmations"
  | "claimConfirmation"
  | "receipts"
  | "movingFlows"
> {
  return {
    async offer(id, operatorId, now) {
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
            status: "offered",
            flow: { step: "offer", updatedAt: now.toISOString() },
          },
        },
        after,
      );
    },
    async markOfferPending(id, pending, now) {
      if (pending)
        return (
          (
            await charges.updateOne(
              {
                _id: key(id),
                ...scope,
                status: "offered",
                "flow.step": "offer",
              },
              {
                $set: {
                  "flow.offerPending": true,
                  "flow.updatedAt": now.toISOString(),
                },
              },
              options,
            )
          ).matchedCount === 1
        );
      // Desmarcar es el «reclamo»: solo quien la quita la manda.
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope, "flow.offerPending": true },
            { $unset: { "flow.offerPending": "" } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async pendingOffers(now) {
      // appointmentAt guarda la zona que escribió la operadora: se compara
      // como instante. Usa el índice { businessId, mode, status, … }.
      return (
        await charges
          .find({
            ...scope,
            status: "offered",
            "flow.step": "offer",
            "flow.offerPending": true,
            attendance: { $ne: "cancelled" },
          })
          .limit(200)
          .toArray()
      )
        .filter((c) => Date.parse(c.appointmentAt) > now.getTime())
        .sort(
          (a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt),
        )
        .slice(0, 50);
    },
    async activeFlow(phone) {
      if (!/^\d{10}$/.test(phone)) return null;
      return charges.findOne(
        { ...scope, "patient.phone": phone, "flow.step": OPEN_STEPS },
        { sort: { "flow.updatedAt": -1 } },
      );
    },
    async advanceFlow(id, from, change, now) {
      const { step, slots, confirmed, ...charge } = change;
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope, "flow.step": from },
            {
              $set: {
                "flow.step": step,
                "flow.updatedAt": now.toISOString(),
                ...(slots ? { "flow.slots": slots } : {}),
                ...(confirmed ? { "flow.confirmed": confirmed } : {}),
                ...charge,
              },
              // El paciente ya está en la conversación: nada pendiente.
              $unset: { "flow.offerPending": "" },
            },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async startPayment(id, now) {
      return charges.findOneAndUpdate(
        {
          _id: key(id),
          ...scope,
          status: "offered",
          "flow.step": "waiting",
          amountMinor: { $gt: 0 },
        },
        {
          $set: {
            status: "sending",
            approvedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 600_000).toISOString(),
          },
        },
        after,
      );
    },
    async reschedule(id, at, now) {
      return charges.findOneAndUpdate(
        {
          _id: key(id),
          ...scope,
          "flow.step": "moving",
          attendance: { $ne: "cancelled" },
        },
        [
          {
            $set: {
              appointmentAt: at,
              attendance: "scheduled",
              // Pagada: espera el recordatorio; sin pagar: vuelve a la oferta.
              "flow.step": {
                $cond: [{ $eq: ["$status", "verified"] }, "paid", "offer"],
              },
              "flow.updatedAt": now.toISOString(),
              "flow.reminded": false,
            },
          },
          { $unset: ["flow.slots", "flow.confirmed"] },
        ],
        after,
      );
    },
    async moveByOperator(id, operatorId, at, now) {
      // Una sola escritura: el paso nuevo se calcula del documento actual
      // (igual que `stepAfterOperatorMove`); el cobro (estado, montos, ids de
      // pey) no se toca.
      const talk = ["reschedule", "moving", "handoff"];
      return charges.findOneAndUpdate(
        {
          _id: key(id),
          ...scope,
          operatorId,
          attendance: "scheduled",
          status: { $in: [...OPERATOR_MOVE_STATUSES] },
        },
        [
          {
            $set: {
              appointmentAt: at,
              flow: {
                $cond: [
                  { $eq: [{ $type: "$flow" }, "object"] },
                  {
                    $mergeObjects: [
                      "$flow",
                      {
                        // $cond en forma de arreglo: pagada → waiting (sin
                        // comprobante), closed (BAJA) o paid; sin pagar y
                        // hablando del cambio → offer o waiting; si no, igual.
                        step: {
                          $cond: [
                            { $eq: ["$status", "verified"] },
                            {
                              $cond: [
                                { $eq: ["$flow.step", "waiting"] },
                                "waiting",
                                {
                                  $cond: [
                                    {
                                      $and: [
                                        { $eq: ["$flow.step", "closed"] },
                                        { $ne: ["$flow.confirmed", "yes"] },
                                      ],
                                    },
                                    "closed",
                                    "paid",
                                  ],
                                },
                              ],
                            },
                            {
                              $cond: [
                                { $in: ["$flow.step", talk] },
                                {
                                  $cond: [
                                    { $eq: ["$status", "offered"] },
                                    "offer",
                                    "waiting",
                                  ],
                                },
                                "$flow.step",
                              ],
                            },
                          ],
                        },
                        updatedAt: now.toISOString(),
                        reminded: false,
                      },
                    ],
                  },
                  "$$REMOVE",
                ],
              },
            },
          },
          { $unset: ["flow.slots", "flow.confirmed"] },
        ],
        after,
      );
    },
    async movingFlows() {
      return charges
        .find({ ...scope, "flow.step": "moving" })
        .sort({ "flow.updatedAt": 1 })
        .limit(20)
        .toArray();
    },
    async receipts() {
      return charges
        .find({ ...scope, status: "verified", "flow.step": "waiting" })
        .limit(10)
        .toArray();
    },
    async confirmations(now) {
      // appointmentAt guarda la zona que escribió la operadora: se compara
      // como instante, no como texto.
      const due = (at: string) => {
        const ms = Date.parse(at) - now.getTime();
        return ms > 0 && ms <= 24 * 3_600_000;
      };
      return (
        await charges
          .find({
            ...scope,
            status: "verified",
            attendance: "scheduled",
            flow: { $exists: true },
            "flow.reminded": { $ne: true },
          })
          .sort({ "flow.updatedAt": 1 })
          .limit(200)
          .toArray()
      )
        .filter((c) => due(c.appointmentAt))
        .slice(0, 10);
    },
    async claimConfirmation(id, now) {
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              status: "verified",
              "flow.reminded": { $ne: true },
            },
            {
              $set: {
                "flow.reminded": true,
                "flow.step": "remind",
                "flow.updatedAt": now.toISOString(),
              },
            },
            options,
          )
        ).modifiedCount === 1
      );
    },
  };
}
