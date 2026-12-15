// /v1 · Alma del equipo: cómo trabaja y habla el consultorio (DECISIONS.md, D18).
// Contrato: docs/api/openapi.yaml. Una por consultorio; PUT reemplaza todo.
// El api lee y escribe `business_soul`; el worker solo la lee para el asistente.
import { getSoul, type SoulStore, saveSoul } from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, readJson, send, throttle } from "../http.js";
import { operation, type V1Operation } from "../types.js";

/** Deps de este recurso (`deps.v1.soul`). */
export type SoulDeps = {
  /** Alma del consultorio; undefined = no disponible (sin permisos en Atlas). */
  open(businessId: string): Promise<SoulStore | undefined>;
};

// GET /v1/soul
export const getSoulOp = operation<"operator">({
  operationId: "getSoul",
  method: "GET",
  path: "/soul",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.soul);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const store = await deps.open(ctx.caller.businessId);
    if (!store) throw new V1Error("unavailable");
    send(ctx, 200, await getSoul(store));
  },
});

// PUT /v1/soul
export const updateSoulOp = operation<"operator">({
  operationId: "updateSoul",
  method: "PUT",
  path: "/soul",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.soul);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const body = await readJson(ctx);
    const store = await deps.open(ctx.caller.businessId);
    if (!store) throw new V1Error("unavailable");
    const result = await saveSoul(
      store,
      body,
      ctx.caller.operatorId,
      ctx.clock.date(),
    );
    if ("error" in result) throw new V1Error("bad_request", result.error);
    send(ctx, 200, result);
  },
});

export const soulOperations: V1Operation[] = [getSoulOp, updateSoulOp];
