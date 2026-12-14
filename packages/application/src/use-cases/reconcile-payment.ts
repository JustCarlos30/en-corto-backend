import { paymentMatches } from "@encorto/domain";
import type { PaymentGateway } from "../ports/payment-gateway.js";
import type { PaymentStore } from "../ports/payment-store.js";

/** Concilia un evento firmado pendiente; true si había trabajo. */
export async function reconcilePayment(
  store: PaymentStore,
  gateway: PaymentGateway,
  now: Date,
): Promise<boolean> {
  const event = await store.nextEvent(now);
  if (!event) return false;
  try {
    const charge = await store.findEventCharge(event);
    if (!charge) {
      await store.eventResult(event.id, "retry", now);
      return true;
    }
    const tx = await gateway.get(event.transactionId);
    if (!tx || tx.status === "PENDING") {
      await store.eventResult(event.id, "retry", now);
      return true;
    }
    if (!paymentMatches(charge, event, tx)) {
      await store.eventResult(event.id, "review", now);
      return true;
    }
    await store.settle(charge, event, now);
    await store.eventResult(event.id, "done", now);
  } catch {
    await store.eventResult(event.id, "retry", now);
  }
  return true;
}
