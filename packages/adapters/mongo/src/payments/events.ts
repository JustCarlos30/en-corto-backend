import type { PaymentStore } from "@encorto/application";
import { duplicate, options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Cola de eventos de pago: recepción idempotente, reclamo con reintentos y revisión.
export function eventOperations({
  scope,
  charges,
  events,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "receive" | "nextEvent" | "findEventCharge" | "eventResult" | "recheck"
> {
  const get = (id: string) => charges.findOne({ _id: key(id), ...scope });
  return {
    async receive(event, now) {
      try {
        await events.insertOne(
          {
            ...event,
            ...scope,
            _id: key(event.id),
            status: "queued",
            dueAt: now,
            attempts: 0,
            receivedAt: now,
          },
          options,
        );
        return "queued";
      } catch (error) {
        if (duplicate(error)) return "duplicate";
        throw error;
      }
    },
    async nextEvent(now) {
      return events.findOneAndUpdate(
        {
          ...scope,
          status: { $in: ["queued", "retry", "processing"] },
          dueAt: { $lte: now },
          attempts: { $lt: 20 },
        },
        {
          $set: {
            status: "processing",
            dueAt: new Date(now.getTime() + 60_000),
          },
          $inc: { attempts: 1 },
        },
        {
          ...options,
          sort: { dueAt: 1, _id: 1 },
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
    },
    async findEventCharge(event) {
      const byTransaction = await charges.findOne({
        ...scope,
        transactionId: event.transactionId,
      });
      if (byTransaction) return byTransaction;
      const byChargeId = event.chargeId
        ? await charges.findOne({
            ...scope,
            _id: key(event.chargeId),
            approvedAt: { $type: "string" },
            $or: [
              { status: { $in: ["sending", "unknown"] } },
              // QR: el transactionId llega con el primer pago.
              {
                payMethod: "qr",
                status: { $in: ["pending", "expired"] },
                transactionId: { $exists: false },
              },
            ],
          })
        : null;
      if (byChargeId) return byChargeId;
      // QR sin metadata de vuelta: el IDC firmado contra el que guardamos al
      // crear el QR. Solo un QR aún sin pago; paymentMatches exige lo demás.
      return event.codiQrId
        ? charges.findOne({
            ...scope,
            payMethod: "qr",
            codiId: event.codiQrId,
            approvedAt: { $type: "string" },
            status: { $in: ["pending", "expired"] },
            transactionId: { $exists: false },
          })
        : null;
    },
    async eventResult(id, status, now) {
      const event = await events.findOne({ ...scope, _id: key(id) });
      await events.updateOne(
        { ...scope, _id: key(id) },
        {
          $set: {
            status:
              status === "retry" && (event?.attempts ?? 20) >= 20
                ? "review"
                : status,
            dueAt: new Date(now.getTime() + 60_000),
          },
        },
        options,
      );
    },
    async recheck(id, now) {
      const charge = await get(id);
      if (!charge) return;
      await events.updateMany(
        {
          ...scope,
          status: { $in: ["review", "retry"] },
          $or: [
            { chargeId: id },
            ...(charge.transactionId
              ? [{ transactionId: charge.transactionId }]
              : []),
          ],
        },
        { $set: { status: "queued", attempts: 0, dueAt: now } },
        options,
      );
    },
  };
}
