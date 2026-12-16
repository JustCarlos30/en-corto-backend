import {
  DAY_TALLY_EXCLUDED,
  dayTallyCounts,
  mexicoDay,
  type PaymentStore,
} from "@encorto/application";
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
  "notification" | "pendingNotification" | "finishNotification" | "dayTally"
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
    async dayTally(now) {
      // D34: «Van X de N» del día. appointmentAt guarda la zona que escribió
      // la operadora y su prefijo AAAA-MM-DD es el día local de esa zona: se
      // trae de ayer a mañana (índice { businessId, mode, appointmentAt }) y
      // se cuenta por instante en la hora del centro de México.
      const day = 86_400_000;
      const from = mexicoDay(new Date(now.getTime() - day));
      const to = mexicoDay(new Date(now.getTime() + day));
      const rows = await charges
        .find(
          {
            ...scope,
            appointmentAt: { $gte: from, $lt: `${to}\uffff` },
            status: { $nin: [...DAY_TALLY_EXCLUDED] },
          },
          { projection: { _id: 0, status: 1, appointmentAt: 1 } },
        )
        .limit(2000)
        .toArray();
      return dayTallyCounts(rows, now);
    },
  };
}
