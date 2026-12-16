import type { Charge, PaymentTransaction } from "@encorto/domain";

export type CreationResult =
  | {
      status: "accepted";
      transactionId: string;
      codiId: string;
      /** Cuenta de pey a la que se mandó; se guarda para conciliar. */
      bankAccountId?: string;
    }
  /** reason: motivo del proveedor, sin datos personales; se muestra a la operadora. */
  | { status: "rejected"; reason?: string }
  | { status: "unknown" };

/** QR CoDi creado: el IDC de Banxico y la imagen PNG en base64 (null si no se generó). */
export type QrResult =
  | {
      status: "accepted";
      qrId: string;
      image: string | null;
      bankAccountId?: string;
    }
  | { status: "rejected"; reason?: string }
  | { status: "unknown" };

export interface PaymentGateway {
  create(charge: Charge): Promise<CreationResult>;
  /** Cobro por QR CoDi, un solo pago y con la misma vigencia que el push. */
  createQr?(charge: Charge): Promise<QrResult>;
  get(transactionId: string): Promise<PaymentTransaction | null>;
}
