// /v1 · Tokens de push de Expo.
// Contrato: docs/api/openapi.yaml. DeviceStore.register/remove; el push lo manda el worker (DECISIONS.md D5).
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.devices`); las define quien lo implemente. */
export type DevicesDeps = Record<string, never>;

// POST /v1/devices
export const registerDevice = operation<"operator">({
  operationId: "registerDevice",
  method: "POST",
  path: "/devices",
  auth: "operator",
  handler: async () => notImplemented(),
});

// DELETE /v1/devices/{id}
export const removeDevice = operation<"operator">({
  operationId: "removeDevice",
  method: "DELETE",
  path: "/devices/{id}",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const devicesOperations: V1Operation[] = [registerDevice, removeDevice];
