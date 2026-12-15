import type { PaymentGateway } from "../ports/payment-gateway.js";
import type { PaymentStore } from "../ports/payment-store.js";
import {
  deliverPaymentNotices,
  type PaymentEvents,
  publishChargeUpdate,
  type YaCayoTemplate,
} from "./payment-notices.js";
import { reconcilePayment } from "./reconcile-payment.js";

/** Ciclo del worker: conciliar, expirar, avisar a la operadora y recordar. */
export async function runPaymentMaintenance(d: {
  store: PaymentStore;
  gateway: PaymentGateway;
  now: () => Date;
  hasOperator: (id: string) => boolean;
  notify: (operatorId: string, id: string, text: string) => Promise<void>;
  remind: (phone: string) => Promise<boolean>;
  simulated: boolean;
  /** Outbox del consultorio: `charge.updated` y `payment.verified` (D4, D7). */
  events?: PaymentEvents;
  /** «¡Ya cayó!» por plantilla aprobada cuando no hay sesión de WhatsApp. */
  template?: YaCayoTemplate;
  /** OPERATOR_WHATSAPP=pointer: «¡Ya cayó!» sin texto libre (ver payment-notices). */
  pointer?: boolean;
}): Promise<void> {
  await reconcilePayment(d.store, d.gateway, d.now());
  for (const charge of await d.store.expiring(d.now())) {
    const tx = await d.gateway.get(charge.transactionId ?? "");
    // PAID sin webhook firmado no acredita dinero. Expirado tampoco impide
    // conciliar un pago tardío cuando finalmente llega evidencia completa.
    if (tx && tx.id === charge.transactionId && tx.status === "PENDING") {
      await d.store.expire(charge.id, d.now());
      if (d.events) await announceExpired(d.events, d.store, charge.id, d.now);
    }
  }
  await deliverPaymentNotices(d);
  for (const candidate of await d.store.reminders(d.now())) {
    if (!(await d.store.claimReminder(candidate.id, d.now()))) continue;
    let status: "accepted" | "unknown" = "unknown";
    try {
      const current = await d.store.get(candidate.id);
      const patient = (await d.store.patients(candidate.patient.phone))[0];
      if (
        current?.status === "pending" &&
        patient?.consent &&
        patient.reminders &&
        current.attendance !== "cancelled" &&
        (await d.remind(candidate.patient.phone))
      )
        status = "accepted";
    } finally {
      await d.store.finishReminder(candidate.id, status);
    }
  }
}

/** `charge.updated` si el cobro de verdad quedó vencido (expire es condicional). */
async function announceExpired(
  events: PaymentEvents,
  store: PaymentStore,
  id: string,
  now: () => Date,
) {
  try {
    const after = await store.get(id);
    if (after?.status === "expired")
      await publishChargeUpdate(events, after, "expired", now());
  } catch {
    // El vencimiento ya quedó guardado; la app lo ve al recargar por REST.
  }
}
