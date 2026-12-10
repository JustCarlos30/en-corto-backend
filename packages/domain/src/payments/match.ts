import type { Charge } from "./charge.js";
import type { PaymentEvent, PaymentTransaction } from "./event.js";

/** Un pago solo acredita el cobro si webhook, transacción y cobro coinciden. */
export function paymentMatches(
  charge: Charge,
  event: PaymentEvent,
  tx: PaymentTransaction,
): boolean {
  return (
    !!charge.approvedAt &&
    ["sending", "pending", "unknown", "expired", "verified"].includes(
      charge.status,
    ) &&
    (!charge.transactionId || charge.transactionId === event.transactionId) &&
    event.transactionId === tx.id &&
    tx.status === "PAID" &&
    tx.currency === "MXN" &&
    tx.paymentMethod === "CODI" &&
    tx.payableType ===
      (charge.payMethod === "qr" ? "API_CODI_QR" : "API_CODI_PN") &&
    (charge.payMethod !== "qr" ||
      !event.codiQrId ||
      event.codiQrId === charge.codiId) &&
    charge.amountMinor === event.amountMinor &&
    charge.amountMinor === tx.amountMinor &&
    (!tx.chargeId || tx.chargeId === charge.id) &&
    (!event.chargeId || event.chargeId === charge.id) &&
    // Si se perdió la respuesta de creación, solo recuperar con correlación
    // firmada y confirmada activamente por el proveedor.
    (!!charge.transactionId ||
      (event.chargeId === charge.id && tx.chargeId === charge.id))
  );
}
