// /v1 · Agenda de un día: mismas reglas que /panel/api/agenda (cobros del día
// por hora de la cita), con cada cobro en el formato `Charge` del contrato.
import {
  appAgenda,
  type PatientIds,
  type PaymentStore,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, send } from "../http.js";
import { operation, type V1Operation } from "../types.js";

/** Deps de este recurso (`deps.v1.agenda`). */
export type AgendaDeps = {
  /** PaymentStore del consultorio (`mongo.forBusiness(businessId)`). */
  open(businessId: string): Promise<PaymentStore>;
  /** `publicId` de los pacientes (`PatientDirectory.idsByPhone`). */
  patientIds(businessId: string): Promise<PatientIds>;
};

// GET /v1/agenda
export const getAgenda = operation<"operator">({
  operationId: "getAgenda",
  method: "GET",
  path: "/agenda",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.agenda);
    const day = ctx.query.get("day") ?? "";
    const { businessId } = ctx.caller;
    const items = await appAgenda({
      store: await deps.open(businessId),
      patientIds: await deps.patientIds(businessId),
      day,
    });
    if (!items) throw new V1Error("bad_request", "day inválido (AAAA-MM-DD).");
    send(ctx, 200, { day, items });
  },
});

export const agendaOperations: V1Operation[] = [getAgenda];
