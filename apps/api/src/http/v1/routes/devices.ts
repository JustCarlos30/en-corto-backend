// /v1 · Tokens de push de Expo.
// Contrato: docs/api/openapi.yaml. El api solo registra; el push lo manda el worker (DECISIONS.md D5).
import { type DeviceStore, registerAppDevice } from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, readJson, send } from "../http.js";
import { operation, type V1Operation } from "../types.js";

/** Deps de este recurso (`deps.v1.devices`). */
export type DevicesDeps = { store: DeviceStore };

// POST /v1/devices
export const registerDevice = operation<"operator">({
  operationId: "registerDevice",
  method: "POST",
  path: "/devices",
  auth: "operator",
  handler: async (ctx) => {
    const { store } = need(ctx.deps.devices);
    const result = await registerAppDevice(
      store,
      {
        operatorId: ctx.caller.operatorId,
        businessId: ctx.caller.businessId,
        ...(ctx.caller.sessionId ? { sessionId: ctx.caller.sessionId } : {}),
      },
      await readJson(ctx),
      ctx.clock.date(),
    );
    if (result.status === "invalid")
      throw new V1Error("unprocessable", result.message);
    send(ctx, 201, result.device);
  },
});

// DELETE /v1/devices/{id}
export const removeDevice = operation<"operator">({
  operationId: "removeDevice",
  method: "DELETE",
  path: "/devices/{id}",
  auth: "operator",
  handler: async (ctx) => {
    const { store } = need(ctx.deps.devices);
    const result = await store.remove(
      ctx.caller.operatorId,
      ctx.params.id ?? "",
    );
    if (result === "none") throw new V1Error("not_found");
    send(ctx, 204);
  },
});

export const devicesOperations: V1Operation[] = [registerDevice, removeDevice];
