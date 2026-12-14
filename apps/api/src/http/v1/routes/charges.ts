// /v1 · Cobros CoDi del consultorio.
// Contrato: docs/api/openapi.yaml. Stores con `forBusiness(caller.businessId)`. Cancelar reutiliza el comando `Cancelar` (lo escribe la operadora: no requiere plan).
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.charges`); las define quien lo implemente. */
export type ChargesDeps = Record<string, never>;

// GET /v1/charges
export const listCharges = operation<"operator">({
  operationId: "listCharges",
  method: "GET",
  path: "/charges",
  auth: "operator",
  handler: async () => notImplemented(),
});

// GET /v1/charges/{id}
export const getCharge = operation<"operator">({
  operationId: "getCharge",
  method: "GET",
  path: "/charges/{id}",
  auth: "operator",
  handler: async () => notImplemented(),
});

// POST /v1/charges/{id}/cancel
export const cancelCharge = operation<"operator">({
  operationId: "cancelCharge",
  method: "POST",
  path: "/charges/{id}/cancel",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const chargesOperations: V1Operation[] = [
  listCharges,
  getCharge,
  cancelCharge,
];
