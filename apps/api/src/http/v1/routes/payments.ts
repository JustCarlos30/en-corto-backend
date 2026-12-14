// /v1 · Pagos verificados por pey. Una captura nunca cuenta.
// Contrato: docs/api/openapi.yaml. Solo cobros `verified` con evidencia de conciliación.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.payments`); las define quien lo implemente. */
export type PaymentsDeps = Record<string, never>;

// GET /v1/payments
export const listPayments = operation<"operator">({
  operationId: "listPayments",
  method: "GET",
  path: "/payments",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const paymentsOperations: V1Operation[] = [listPayments];
