// /v1 · Perfil de la operadora y del consultorio.
// Contrato: docs/api/openapi.yaml. Perfil de `AccountStore`; la CLABE sale enmascarada (últimos 4). Cambiar CLABE re-registra en pey: `bank.status` vuelve a `por-registrar`.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.me`); las define quien lo implemente. */
export type MeDeps = Record<string, never>;

// GET /v1/me
export const getMe = operation<"operator">({
  operationId: "getMe",
  method: "GET",
  path: "/me",
  auth: "operator",
  handler: async () => notImplemented(),
});

// PATCH /v1/me
export const updateMe = operation<"operator">({
  operationId: "updateMe",
  method: "PATCH",
  path: "/me",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const meOperations: V1Operation[] = [getMe, updateMe];
