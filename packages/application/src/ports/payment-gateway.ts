import type { Charge, PaymentTransaction } from "@yacayo/domain";

export interface PaymentGateway {
  create(
    charge: Charge,
  ): Promise<
    | { status: "accepted"; transactionId: string; codiId: string }
    | { status: "rejected" | "unknown" }
  >;
  get(transactionId: string): Promise<PaymentTransaction | null>;
}
