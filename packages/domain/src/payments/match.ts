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
    (["sending", "pending", "unknown", "expired", "verified"].includes(
      charge.status,
    ) ||
      // Cancelado con un cobro CoDi ya creado en pey (D24): si de verdad se
      // pagó, el pago cuenta igual; solo con el id de transacción guardado.
      (charge.status === "cancelled" &&
        !!charge.transactionId &&
        charge.transactionId === event.transactionId)) &&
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
    // El dinero debe haber caído en la cuenta a la que se mandó el cobro
    // (la CLABE del consultorio o la de la plataforma). Cobros viejos sin
    // cuenta guardada conservan la regla anterior.
    (!charge.bankAccountId || event.bankAccountId === charge.bankAccountId) &&
    // Si se perdió la respuesta de creación, solo recuperar con correlación
    // firmada y confirmada activamente por el proveedor.
    (!!charge.transactionId ||
      (event.chargeId === charge.id && tx.chargeId === charge.id) ||
      qrCorrelates(charge, event))
  );
}

/**
 * QR sin metadata de vuelta: el IDC que pey firmó en el webhook es el mismo que
 * pey nos devolvió al crear el QR y guardamos en `codiId`. El resto de la regla
 * (consulta PAID, tipo API_CODI_QR, monto e id de transacción) no cambia.
 */
function qrCorrelates(charge: Charge, event: PaymentEvent): boolean {
  return (
    charge.payMethod === "qr" &&
    typeof charge.codiId === "string" &&
    charge.codiId.length > 0 &&
    event.codiQrId === charge.codiId
  );
}
