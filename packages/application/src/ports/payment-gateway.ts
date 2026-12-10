import type { Charge, PaymentTransaction } from "@yacayo/domain";

export interface PaymentGateway {
  create(charge: Charge): Promise<
    | { status: "accepted"; transactionId: string; codiId: string }
    /** reason: motivo del proveedor, sin datos personales; se muestra a la operadora. */
    | { status: "rejected"; reason?: string }
    | { status: "unknown" }
  >;
  get(transactionId: string): Promise<PaymentTransaction | null>;
}
