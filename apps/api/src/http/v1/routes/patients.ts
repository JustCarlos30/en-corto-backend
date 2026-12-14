// /v1 · Pacientes del consultorio.
// Contrato: docs/api/openapi.yaml. Id opaco (ObjectId), nunca el teléfono en la
// URL. Altas con la validación del panel; el consentimiento lo declara la
// operadora al guardar y queda registrado quién y cuándo.
import {
  appPatientDetail,
  importAppPatients,
  listAppPatients,
  type PanelStore,
  type PatientDirectory,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, page, pageLimit, readJson, send, throttle } from "../http.js";
import { operation, type V1Operation } from "../types.js";

/** Importar 200 pacientes cabe holgado (mismo tope que el panel). */
const IMPORT_BODY_LIMIT = 32 * 1024;

/** Deps de este recurso (`deps.v1.patients`). */
export type PatientsDeps = {
  /** Stores del consultorio; el businessId sale del registro, nunca del cliente. */
  open(businessId: string): Promise<{
    store: Pick<PanelStore, "savePatient">;
    directory: PatientDirectory;
  }>;
};

// GET /v1/patients
export const listPatients = operation<"operator">({
  operationId: "listPatients",
  method: "GET",
  path: "/patients",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.patients);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const limit = pageLimit(ctx.query);
    const { directory } = await deps.open(ctx.caller.businessId);
    const result = await listAppPatients(directory, {
      q: ctx.query.get("q"),
      cursor: ctx.query.get("cursor"),
      limit,
    });
    if (result === "invalid") throw new V1Error("bad_request");
    send(ctx, 200, page(result.items, result.nextCursor));
  },
});

// POST /v1/patients
export const createPatients = operation<"operator">({
  operationId: "createPatients",
  method: "POST",
  path: "/patients",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.patients);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const body = await readJson(ctx, IMPORT_BODY_LIMIT);
    const { store } = await deps.open(ctx.caller.businessId);
    const result = await importAppPatients(
      store,
      ctx.caller.operatorId,
      body,
      ctx.clock.date(),
    );
    if ("error" in result) throw new V1Error("unprocessable", result.error);
    send(ctx, 200, result);
  },
});

// GET /v1/patients/{id}
export const getPatient = operation<"operator">({
  operationId: "getPatient",
  method: "GET",
  path: "/patients/{id}",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.patients);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const { directory } = await deps.open(ctx.caller.businessId);
    const detail = await appPatientDetail(directory, ctx.params.id ?? "");
    if (!detail) throw new V1Error("not_found");
    send(ctx, 200, detail);
  },
});

export const patientsOperations: V1Operation[] = [
  listPatients,
  createPatients,
  getPatient,
];
