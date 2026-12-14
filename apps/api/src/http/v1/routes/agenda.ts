// /v1 · Agenda de un día.
// Contrato: docs/api/openapi.yaml. Reutilizar `panelAgenda`.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.agenda`); las define quien lo implemente. */
export type AgendaDeps = Record<string, never>;

// GET /v1/agenda
export const getAgenda = operation<"operator">({
  operationId: "getAgenda",
  method: "GET",
  path: "/agenda",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const agendaOperations: V1Operation[] = [getAgenda];
