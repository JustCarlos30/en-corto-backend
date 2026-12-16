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
  | "confirmByPayment"
  | "claimPaidAck"
  | "receipts"
  | "movingFlows"
  | "codiNotices"
  | "claimCodiNotice"
  | "stopCodiNotices"
  | "restartCodi"
  | "reopenRejectedCodi"
  | "unconfirmedDue"
  | "claimUnconfirmed"
  | "markReoffered"
  | "markOffered"
> {
  return {
    async offer(id, operatorId, now, offerOptions) {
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
            flow: {
              step: "offer",
              updatedAt: now.toISOString(),
              ...(offerOptions?.attendanceOnly ? { attendanceOnly: true } : {}),
            },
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
              // Pagada: espera el recordatorio; ofrecida: vuelve a la oferta;
              // con un cobro CoDi ya creado (D29: «Cambiar la cita» tras
              // vencer): sigue esperando ese cobro, no se ofrece otro.
              "flow.step": {
                $cond: [
                  { $eq: ["$status", "verified"] },
                  "paid",
                  {
                    $cond: [
                      { $eq: ["$status", "offered"] },
                      "offer",
                      "waiting",
                    ],
                  },
                ],
              },
              "flow.updatedAt": now.toISOString(),
              "flow.reminded": false,
              // D39: el cliente eligió este horario; sin pagar, eso ya es su
              // confirmación. La pagada sigue con su recordatorio (D25).
              "flow.confirmed": {
                $cond: [{ $eq: ["$status", "offered"] }, "yes", "$$REMOVE"],
              },
            },
          },
          { $unset: ["flow.slots"] },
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
    async codiNotices(now) {
      // D29: solicitudes CoDi del flujo por vencer, vencidas o por recordar;
      // las de hace más de 2 h ya no (la ventana y el contexto no sirven).
      return charges
        .find({
          ...scope,
          "flow.step": "waiting",
          status: { $in: ["pending", "expired"] },
          expiresAt: {
            $lte: new Date(now.getTime() + 3 * 60_000).toISOString(),
            $gt: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
          },
          "flow.codi.later": { $ne: true },
          "flow.codi.nudgedAt": { $exists: false },
        })
        .sort({ expiresAt: 1 })
        .limit(50)
        .toArray();
    },
    async claimCodiNotice(id, kind, expiresAt, now) {
      // Reclamo antes de mandar: misma solicitud (expiresAt), sin pagar.
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              "flow.step": "waiting",
              status: { $in: ["pending", "expired"] },
              expiresAt,
              [`flow.codi.${kind}`]: { $exists: false },
              "flow.codi.later": { $ne: true },
            },
            { $set: { [`flow.codi.${kind}`]: now.toISOString() } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async stopCodiNotices(id) {
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              flow: { $type: "object" },
              "flow.codi.later": { $ne: true },
            },
            { $set: { "flow.codi.later": true } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async restartCodi(id, expiresAt, now) {
      // Otra solicitud CoDi en el mismo cobro: solo la vencida y ya avisada,
      // sin pagar y bajo el tope. El reclamo es este cambio de estado; los
      // ids de la solicitud anterior se quitan (un pago tardío de ella no
      // coincide con la nueva y queda en revisión, nunca cuenta solo).
      return charges.findOneAndUpdate(
        {
          _id: key(id),
          ...scope,
          "flow.step": "waiting",
          status: { $in: ["pending", "expired"] },
          expiresAt,
          "flow.codi.expiredAt": { $exists: true },
          "flow.codi.later": { $ne: true },
          $or: [
            { "flow.codi.retries": { $exists: false } },
            { "flow.codi.retries": { $lt: 2 } },
          ],
        },
        [
          {
            $set: {
              status: "sending",
              expiresAt: new Date(now.getTime() + 600_000).toISOString(),
              "flow.updatedAt": now.toISOString(),
              // Expresión (no objeto literal): reemplaza los avisos anteriores
              // en vez de mezclarlos.
              "flow.codi": {
                $mergeObjects: [
                  {
                    retries: {
                      $add: [{ $ifNull: ["$flow.codi.retries", 0] }, 1],
                    },
                  },
                ],
              },
            },
          },
          {
            $unset: ["transactionId", "transactionKey", "codiId", "nextCheck"],
          },
        ],
        after,
      );
    },
    async reopenRejectedCodi(id, now) {
      // D33: el push rechazado no creó nada en pey; el reclamo es este cambio
      // de estado y cuenta como un reintento (mismo tope que restartCodi).
      return charges.findOneAndUpdate(
        {
          _id: key(id),
          ...scope,
          status: "rejected",
          "flow.step": "waiting",
          payMethod: { $ne: "qr" },
          transactionId: { $exists: false },
          codiId: { $exists: false },
          $or: [
            { "flow.codi.retries": { $exists: false } },
            { "flow.codi.retries": { $lt: 2 } },
          ],
        },
        [
          {
            $set: {
              status: "offered",
              "flow.step": "method",
              "flow.updatedAt": now.toISOString(),
              "flow.codi": {
                $mergeObjects: [
                  {
                    retries: {
                      $add: [{ $ifNull: ["$flow.codi.retries", 0] }, 1],
                    },
                  },
                ],
              },
            },
          },
          { $unset: ["expiresAt", "nextCheck"] },
        ],
        after,
      );
    },
    async unconfirmedDue(now) {
      // D30: invitaciones sin contestar con la cita en las próximas 24 h.
      // appointmentAt guarda la zona que escribió la operadora: se compara
      // como instante. Usa el índice { businessId, mode, status, … }.
      const t = now.getTime();
      return (
        await charges
          .find({
            ...scope,
            status: "offered",
            "flow.step": "offer",
            // D39: quien eligió su horario al reagendar ya confirmó.
            "flow.confirmed": { $ne: "yes" },
            attendance: { $ne: "cancelled" },
          })
          .limit(200)
          .toArray()
      )
        .filter((c) => {
          const at = Date.parse(c.appointmentAt);
          return at > t && at - t <= 24 * 3_600_000;
        })
        .sort(
          (a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt),
        )
        .slice(0, 50);
    },
    async claimUnconfirmed(id, notice, now) {
      // Reclamo antes de mandar: una vez por hora de cita, sin confirmar.
      // Con recordatorio, el flujo de este cobro pasa a ser el más reciente
      // del cliente: su respuesta («Sí, confirmo») llega a esta cita.
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              status: "offered",
              "flow.step": "offer",
              "flow.confirmed": { $ne: "yes" },
              attendance: { $ne: "cancelled" },
              appointmentAt: notice.appointmentAt,
              "flow.unconfirmed.appointmentAt": { $ne: notice.appointmentAt },
            },
            {
              $set: {
                "flow.unconfirmed": notice,
                ...(notice.remindedAt
                  ? { "flow.updatedAt": now.toISOString() }
                  : {}),
              },
            },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async markReoffered(id, now) {
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope, status: "offered", "flow.step": "offer" },
            { $set: { "flow.reofferedAt": now.toISOString() } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async markOffered(id, now) {
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope, status: "offered", "flow.step": "offer" },
            { $set: { "flow.offeredAt": now.toISOString() } },
            options,
          )
        ).matchedCount === 1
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
    async confirmByPayment(id) {
      // D36: el pago fue la confirmación. No cambia el paso: si falta el
      // comprobante (`waiting`), sigue saliendo.
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              status: "verified",
              flow: { $type: "object" },
              "flow.reminded": { $ne: true },
            },
            { $set: { "flow.reminded": true, "flow.confirmed": "yes" } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async claimPaidAck(id, now) {
      // D36: una respuesta por ráfaga (cada 10 min). Solo la marca; el cobro
      // no cambia: un pago cuenta solo con el webhook firmado de pey.
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              flow: { $type: "object" },
              $or: [
                { "flow.paidClaimAt": { $exists: false } },
                {
                  "flow.paidClaimAt": {
                    $lte: new Date(now.getTime() - 600_000).toISOString(),
                  },
                },
              ],
            },
            { $set: { "flow.paidClaimAt": now.toISOString() } },
            options,
          )
        ).modifiedCount === 1
      );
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
