import { createHash } from "node:crypto";
import type {
  Charge,
  PaymentGateway,
  PaymentTransaction,
} from "@encorto/application";

/** Solo preview: la consulta simulada jamás acredita sin un webhook firmado de prueba. */
export function createPreviewPeyGateway(): PaymentGateway {
  const transactions = new Map<string, PaymentTransaction>();
  return {
    async create(charge: Charge) {
      const id = createHash("sha256")
        .update(charge.id)
        .digest("hex")
        .slice(0, 26)
        .toUpperCase();
      transactions.set(id, {
        id,
        chargeId: charge.id,
        amountMinor: charge.amountMinor,
        status: "PAID",
        currency: "MXN",
        paymentMethod: "CODI",
        payableType: "API_CODI_PN",
      });
      return {
        status: "accepted",
        transactionId: id,
        codiId: "00000000000000000000",
      };
    },
    async createQr(charge: Charge) {
      return {
        status: "accepted" as const,
        qrId: `prev${charge.id.slice(0, 12)}`,
        image: null,
      };
    },
    async get(id) {
      return transactions.get(id) ?? null;
    },
  };
}
