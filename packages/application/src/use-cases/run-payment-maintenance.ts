import type { Charge } from "@encorto/domain";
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
  /** Recordatorio de pago al paciente; false si no salió. */
  remind: (charge: Charge) => Promise<boolean>;
  simulated: boolean;
  /** Outbox del consultorio: `charge.updated` y `payment.verified` (D4, D7). */
  events?: PaymentEvents;
  /** «¡Ya cayó!» por plantilla aprobada (aviso opcional, además del push). */
  template?: YaCayoTemplate;
  /** D42: «¡Ya cayó!» en el chat de la app, firmado por El Banco. */
  chat?: (charge: Charge, text: string) => Promise<void>;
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
  // Sin respuesta clara de pey al crearlos (D31): si nadie pagó cuando ya
  // venció la solicitud, queda vencido como cualquier otro, sin alarma; el
  // paciente recibe el aviso de vencido con «Mandar otro código».
  for (const charge of (await d.store.expireUncertain?.(d.now())) ?? []) {
    console.log(`pey codi: charge=${charge.id.slice(0, 8)} unknown→expired`);
    if (d.events) await announceExpired(d.events, d.store, charge.id, d.now);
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
        (await d.remind(current))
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
