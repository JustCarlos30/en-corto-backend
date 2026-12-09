// Evidencia del proveedor: webhook firmado y transacción consultada.
export type PaymentEvent = {
  id: string;
  transactionId: string;
  amountMinor: number;
  apiKeyId: string;
  bankAccountId: string;
  datePaid: number;
  chargeId?: string;
  trackingKey?: string;
  senderBankCode?: string;
};
export type PaymentTransaction = {
  id: string;
  amountMinor: number;
  status: "PENDING" | "PAID";
  currency: string;
  payableType: string;
  paymentMethod: string;
  chargeId?: string;
  datePaid?: number;
  trackingKey?: string;
};
