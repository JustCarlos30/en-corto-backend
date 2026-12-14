// /v1 · Planes del asistente: ver, proponer, aprobar y rechazar.
// Contrato: docs/api/openapi.yaml. Aprobar pasa por `claimPlanSteps` + `executeAssistantOperation`, igual que el `Sí` de WhatsApp. `POST /plans` valida cada paso con `parseOperation` y la misma lista permitida que `planFromMessage`.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.plans`); las define quien lo implemente. */
export type PlansDeps = Record<string, never>;

// GET /v1/plans
export const listPlans = operation<"operator">({
  operationId: "listPlans",
  method: "GET",
  path: "/plans",
  auth: "operator",
  handler: async () => notImplemented(),
});

// GET /v1/plans/{id}
export const getPlan = operation<"operator">({
  operationId: "getPlan",
  method: "GET",
  path: "/plans/{id}",
  auth: "operator",
  handler: async () => notImplemented(),
});

// POST /v1/plans
export const createPlan = operation<"operator">({
  operationId: "createPlan",
  method: "POST",
  path: "/plans",
  auth: "operator",
  handler: async () => notImplemented(),
});

// POST /v1/plans/{id}/approve
export const approvePlan = operation<"operator">({
  operationId: "approvePlan",
  method: "POST",
  path: "/plans/{id}/approve",
  auth: "operator",
  handler: async () => notImplemented(),
});

// POST /v1/plans/{id}/reject
export const rejectPlan = operation<"operator">({
  operationId: "rejectPlan",
  method: "POST",
  path: "/plans/{id}/reject",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const plansOperations: V1Operation[] = [
  listPlans,
  getPlan,
  createPlan,
  approvePlan,
  rejectPlan,
];
