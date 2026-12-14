import {
  type PaymentEvent,
  type PaymentTransaction,
  moneyMinor,
} from "@encorto/application";
import { idPattern, obj } from "./shared.js";

// Traducción de payloads de PEY a los tipos del puerto de pagos.

/** chargeId propio enviado como metadata; se ignora si no tiene el formato. */
export const correlation = (metadata: unknown) => {
  const value = obj(obj(metadata).externalMetadata).chargeId;
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value)
    ? value
    : undefined;
};

/** Respuesta de /transaction/{id}; null si no corresponde o no es confiable. */
export function toTransaction(
  id: string,
  data: Record<string, unknown>,
): PaymentTransaction | null {
  const amountMinor = moneyMinor(data.amount);
  if (
    data.id !== id ||
    !amountMinor ||
    !["PENDING", "PAID"].includes(String(data.status))
  )
    return null;
  const chargeId = correlation(data.metadata);
  const trackingKey = obj(data.metadata).trackingKey;
  return {
    id,
    amountMinor,
    status: data.status as "PENDING" | "PAID",
    currency: String(data.currency),
    payableType: String(data.payableType),
    paymentMethod: String(data.paymentMethod),
    ...(chargeId ? { chargeId } : {}),
    ...(typeof data.datePaid === "number" ? { datePaid: data.datePaid } : {}),
    ...(typeof trackingKey === "string" ? { trackingKey } : {}),
  };
}

const reportedId = (value: unknown) =>
  typeof value === "string" && idPattern.test(value) ? value : "";

/** Evento codi.pn/qr.payment_received ya autenticado; null si es inválido. */
export function toPaymentEvent(
  deliveryId: string,
  data: Record<string, unknown>,
  account: { apiKeyId?: string; bankAccountId?: string },
  now: Date,
): PaymentEvent | null {
  const amountMinor = moneyMinor(data.amount);
  if (
    !amountMinor ||
    typeof data.transactionId !== "string" ||
    !idPattern.test(data.transactionId) ||
    !Number.isSafeInteger(data.datePaid) ||
    Number(data.datePaid) <= 0 ||
    Number(data.datePaid) > now.getTime() / 1000 + 60
  )
    return null;
  const metadata = obj(data.metadata);
  const chargeId = correlation(data.metadata);
  const senderBankCode = String(metadata.bankCode ?? "");
  return {
    id: deliveryId,
    transactionId: data.transactionId,
    amountMinor,
    // Sin ID configurado se registra el que informa pey, si tiene forma válida.
    apiKeyId: account.apiKeyId ?? reportedId(data.apiKeyId),
    bankAccountId: account.bankAccountId ?? reportedId(data.bankAccountId),
    datePaid: Number(data.datePaid),
    ...(chargeId ? { chargeId } : {}),
    ...(typeof metadata.trackingKey === "string" &&
    /^[A-Za-z0-9]{1,30}$/.test(metadata.trackingKey)
      ? { trackingKey: metadata.trackingKey }
      : {}),
    ...(/^\d{5}$/.test(senderBankCode) ? { senderBankCode } : {}),
    ...(typeof data.codiQrId === "string" &&
    /^[A-Za-z0-9]{6,40}$/.test(data.codiQrId)
      ? { codiQrId: data.codiQrId }
      : {}),
  };
}
