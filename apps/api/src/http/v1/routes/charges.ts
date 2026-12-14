// /v1 · Cobros CoDi del consultorio.
// Contrato: docs/api/openapi.yaml. Stores con `forBusiness(caller.businessId)`.
// Cancelar reutiliza la semántica del comando `Cancelar` (lo escribe la
// operadora: no requiere plan), pero el api no escribe cobros: encola el
// pedido y el worker lo ejecuta. Nunca sale el teléfono completo del paciente.
// Reglas en packages/application/src/use-cases/app-charges.ts.
import {
  type ChargeRequestQueue,
  cancelAppCharge,
  decodeChargeCursor,
  isPaymentStatus,
  listAppCharges,
  type PatientIds,
  type PaymentStore,
  toAppCharges,
  validDay,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, page, pageLimit, send } from "../http.js";
import { operation, type V1Context, type V1Operation } from "../types.js";

/** Deps de este recurso (`deps.v1.charges`). */
export type ChargesDeps = {
  /**
   * PaymentStore del consultorio (`mongo.forBusiness(businessId)`), de solo
   * lectura: el api nunca escribe `payment_charges`.
   */
  open(businessId: string): Promise<PaymentStore>;
  /** `publicId` de los pacientes (`PatientDirectory.idsByPhone`). */
  patientIds(businessId: string): Promise<PatientIds>;
  /** Cola de pedidos que ejecuta el worker (`app_charge_requests`). */
  requests(businessId: string): Promise<ChargeRequestQueue>;
  /** Cuánto espera cancelar al worker antes de responder 202 (ms, 4000). */
  waitMs?: number;
  /** Intervalo de ese sondeo (ms, por omisión 200). */
  pollMs?: number;
};

const context = async (ctx: V1Context<"operator">) => {
  const deps = need(ctx.deps.charges);
  const { businessId } = ctx.caller;
  const [store, patientIds] = await Promise.all([
    deps.open(businessId),
    deps.patientIds(businessId),
  ]);
  return { deps, store, patientIds };
};

const one = async (
  charge: Parameters<typeof toAppCharges>[0][number],
  patientIds: PatientIds,
) => (await toAppCharges([charge], patientIds))[0];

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
    const { store, patientIds } = await context(ctx);
    const result = await listAppCharges({
      store,
      patientIds,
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
    const { store, patientIds } = await context(ctx);
    const charge = await store.get(ctx.params.id ?? "");
    if (!charge) throw new V1Error("not_found", "Ese cobro no existe.");
    send(ctx, 200, await one(charge, patientIds));
  },
});

// POST /v1/charges/{id}/cancel
export const cancelCharge = operation<"operator">({
  operationId: "cancelCharge",
  method: "POST",
  path: "/charges/{id}/cancel",
  auth: "operator",
  handler: async (ctx) => {
    const { deps, store, patientIds } = await context(ctx);
    const result = await cancelAppCharge({
      store,
      requests: await deps.requests(ctx.caller.businessId),
      operatorId: ctx.caller.operatorId,
      id: ctx.params.id ?? "",
      now: ctx.clock.date(),
      ...(deps.waitMs !== undefined ? { waitMs: deps.waitMs } : {}),
      ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
    });
    if (result.kind === "not_found")
      throw new V1Error("not_found", "Ese cobro no existe.");
    if (result.kind === "conflict")
      throw new V1Error("conflict", result.message);
    // 202: el worker aún no lo ejecuta; llega como `charge.updated`.
    send(
      ctx,
      result.kind === "queued" ? 202 : 200,
      await one(result.charge, patientIds),
    );
  },
});

export const chargesOperations: V1Operation[] = [
  listCharges,
  getCharge,
  cancelCharge,
];
