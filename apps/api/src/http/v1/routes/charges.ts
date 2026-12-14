// /v1 · Cobros CoDi del consultorio.
// Contrato: docs/api/openapi.yaml. Stores con `forBusiness(caller.businessId)`.
// Cancelar reutiliza la semántica del comando `Cancelar` (lo escribe la
// operadora: no requiere plan). Nunca sale el teléfono completo del paciente.
// Reglas en packages/application/src/use-cases/app-charges.ts.
import {
  type EventOutbox,
  type PaymentStore,
  cancelAppCharge,
  decodeChargeCursor,
  isPaymentStatus,
  listAppCharges,
  toAppCharge,
  validDay,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, page, pageLimit, send } from "../http.js";
import { type V1Context, type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.charges`). */
export type ChargesDeps = {
  /** PaymentStore del consultorio (`mongo.forBusiness(businessId)`). */
  open(businessId: string): Promise<PaymentStore>;
  /** Id opaco del paciente (`appPatientId`); nunca su teléfono. */
  patientId(businessId: string, phone: string): string;
  /** Outbox de eventos: `charge.updated` al cancelar. */
  events?: EventOutbox;
};

const context = async (ctx: V1Context<"operator">) => {
  const deps = need(ctx.deps.charges);
  const { businessId } = ctx.caller;
  return {
    deps,
    store: await deps.open(businessId),
    patientId: (phone: string) => deps.patientId(businessId, phone),
  };
};

/** `?from=`/`?to=`: AAAA-MM-DD o 400. */
function day(ctx: V1Context<"operator">, name: string): string | undefined {
  const value = ctx.query.get(name);
  if (value === null) return undefined;
  if (!validDay(value)) throw new V1Error("bad_request", `${name} inválido.`);
  return value;
}

// GET /v1/charges
export const listCharges = operation<"operator">({
  operationId: "listCharges",
  method: "GET",
  path: "/charges",
  auth: "operator",
  handler: async (ctx) => {
    const from = day(ctx, "from");
    const to = day(ctx, "to");
    if (from && to && from > to)
      throw new V1Error("bad_request", "from debe ser antes de to.");
    const status = ctx.query.get("status");
    if (status !== null && !isPaymentStatus(status))
      throw new V1Error("bad_request", "status inválido.");
    const cursor = ctx.query.get("cursor");
    const after = cursor ? decodeChargeCursor(cursor) : undefined;
    if (after === null) throw new V1Error("bad_request", "cursor inválido.");
    const limit = pageLimit(ctx.query);
    const { store, patientId } = await context(ctx);
    const result = await listAppCharges({
      store,
      patientId,
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(status !== null && isPaymentStatus(status) ? { status } : {}),
      ...(after ? { after } : {}),
      limit,
    });
    send(ctx, 200, page(result.items, result.nextCursor));
  },
});

// GET /v1/charges/{id}
export const getCharge = operation<"operator">({
  operationId: "getCharge",
  method: "GET",
  path: "/charges/{id}",
  auth: "operator",
  handler: async (ctx) => {
    const { store, patientId } = await context(ctx);
    const charge = await store.get(ctx.params.id ?? "");
    if (!charge) throw new V1Error("not_found", "Ese cobro no existe.");
    send(ctx, 200, toAppCharge(charge, patientId));
  },
});

// POST /v1/charges/{id}/cancel
export const cancelCharge = operation<"operator">({
  operationId: "cancelCharge",
  method: "POST",
  path: "/charges/{id}/cancel",
  auth: "operator",
  handler: async (ctx) => {
    const { deps, store, patientId } = await context(ctx);
    const result = await cancelAppCharge({
      store,
      ...(deps.events ? { events: deps.events } : {}),
      businessId: ctx.caller.businessId,
      operatorId: ctx.caller.operatorId,
      id: ctx.params.id ?? "",
      now: ctx.clock.date(),
    });
    if (result.kind === "not_found")
      throw new V1Error("not_found", "Ese cobro no existe.");
    if (result.kind === "conflict")
      throw new V1Error("conflict", result.message);
    send(ctx, 200, toAppCharge(result.charge, patientId));
  },
});

export const chargesOperations: V1Operation[] = [
  listCharges,
  getCharge,
  cancelCharge,
];
