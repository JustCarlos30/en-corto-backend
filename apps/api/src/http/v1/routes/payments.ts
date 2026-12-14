// /v1 · Pagos verificados por pey. Una captura nunca cuenta.
// Contrato: docs/api/openapi.yaml. Solo cobros `verified` (webhook firmado de
// pey + conciliación), con las huellas del CEP si la operadora lo adjuntó.
import {
  listVerifiedPayments,
  type PaymentHistory,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, page, pageLimit, send, throttle } from "../http.js";
import { operation, type V1Operation } from "../types.js";

/** Deps de este recurso (`deps.v1.payments`). */
export type PaymentsDeps = {
  /** Pagos del consultorio; el businessId sale del registro. */
  open(businessId: string): Promise<PaymentHistory>;
};

// GET /v1/payments
export const listPayments = operation<"operator">({
  operationId: "listPayments",
  method: "GET",
  path: "/payments",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.payments);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const limit = pageLimit(ctx.query);
    const history = await deps.open(ctx.caller.businessId);
    const result = await listVerifiedPayments(history, {
      from: ctx.query.get("from"),
      to: ctx.query.get("to"),
      cursor: ctx.query.get("cursor"),
      limit,
    });
    if (result === "invalid") throw new V1Error("bad_request");
    send(ctx, 200, page(result.items, result.nextCursor));
  },
});

export const paymentsOperations: V1Operation[] = [listPayments];
