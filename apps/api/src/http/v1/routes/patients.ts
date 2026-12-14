// /v1 · Pacientes del consultorio.
// Contrato: docs/api/openapi.yaml. Reutilizar `listPanelPatients`, `savePanelPatients` (consentimiento declarado por la operadora) con el store del tenant.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.patients`); las define quien lo implemente. */
export type PatientsDeps = Record<string, never>;

// GET /v1/patients
export const listPatients = operation<"operator">({
  operationId: "listPatients",
  method: "GET",
  path: "/patients",
  auth: "operator",
  handler: async () => notImplemented(),
});

// POST /v1/patients
export const createPatients = operation<"operator">({
  operationId: "createPatients",
  method: "POST",
  path: "/patients",
  auth: "operator",
  handler: async () => notImplemented(),
});

// GET /v1/patients/{id}
export const getPatient = operation<"operator">({
  operationId: "getPatient",
  method: "GET",
  path: "/patients/{id}",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const patientsOperations: V1Operation[] = [
  listPatients,
  createPatients,
  getPatient,
];
