import { formatPesos } from "@encorto/domain";
import type { PaymentGateway } from "../ports/payment-gateway.js";
import type { PaymentStore } from "../ports/payment-store.js";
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
}): Promise<void> {
  await reconcilePayment(d.store, d.gateway, d.now());
  for (const charge of await d.store.expiring(d.now())) {
    const tx = await d.gateway.get(charge.transactionId ?? "");
    // PAID sin webhook firmado no acredita dinero. Expirado tampoco impide
    // conciliar un pago tardío cuando finalmente llega evidencia completa.
    if (tx && tx.id === charge.transactionId && tx.status === "PENDING")
      await d.store.expire(charge.id, d.now());
  }
  const notice = await d.store.notification(d.now());
  if (notice) {
    let status: "accepted" | "unknown" = "unknown";
    try {
      if (
        d.hasOperator(notice.operatorId) &&
        (await d.store.canNotify(notice.operatorId, d.now()))
      ) {
        await d.notify(
          notice.operatorId,
          notice.id,
          `${d.simulated ? "SIMULACIÓN: " : ""}¡Ya cayó! Cobro ${notice.id}, $${formatPesos(notice.amountMinor)} MXN verificado. Consulta Agenda para ver el total.`,
        );
        status = "accepted";
      }
    } finally {
      await d.store.finishNotification(notice.id, status);
    }
  }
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
