// /v1 · Memoria del negocio: ver y olvidar (espejo del panel).
// Contrato: docs/api/openapi.yaml. Reutilizar `listPanelMemory` y `forgetPanelFact`.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.memory`); las define quien lo implemente. */
export type MemoryDeps = Record<string, never>;

// GET /v1/memory
export const listMemory = operation<"operator">({
  operationId: "listMemory",
  method: "GET",
  path: "/memory",
  auth: "operator",
  handler: async () => notImplemented(),
});

// DELETE /v1/memory/{id}
export const forgetMemory = operation<"operator">({
  operationId: "forgetMemory",
  method: "DELETE",
  path: "/memory/{id}",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const memoryOperations: V1Operation[] = [listMemory, forgetMemory];
