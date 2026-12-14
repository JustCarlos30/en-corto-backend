// /v1 · Memoria del negocio: ver y olvidar (espejo del panel).
// Contrato: docs/api/openapi.yaml. Mismos casos de uso que /panel/api/memoria:
// olvidar borra el contenido y deja quién y cuándo (auditoría).
import {
  type PanelMemoryStore,
  forgetPanelFact,
  listPanelMemory,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, send, throttle } from "../http.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.memory`). */
export type MemoryDeps = {
  /** Memoria del consultorio; undefined = no disponible (sin permisos en Atlas). */
  open(businessId: string): Promise<PanelMemoryStore | undefined>;
};

// GET /v1/memory
export const listMemory = operation<"operator">({
  operationId: "listMemory",
  method: "GET",
  path: "/memory",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.memory);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const memory = await deps.open(ctx.caller.businessId);
    send(ctx, 200, {
      available: Boolean(memory),
      items: memory ? await listPanelMemory(memory) : [],
    });
  },
});

// DELETE /v1/memory/{id}
export const forgetMemory = operation<"operator">({
  operationId: "forgetMemory",
  method: "DELETE",
  path: "/memory/{id}",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.memory);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const memory = await deps.open(ctx.caller.businessId);
    if (!memory) throw new V1Error("unavailable");
    const result = await forgetPanelFact(
      memory,
      ctx.params.id,
      ctx.caller.operatorId,
      ctx.clock.date(),
    );
    // Un id mal formado no existe en este consultorio.
    if (result !== "forgotten") throw new V1Error("not_found");
    send(ctx, 204);
  },
});

export const memoryOperations: V1Operation[] = [listMemory, forgetMemory];
