// /v1 · Preferencias de avisos push (por operadora).
// Contrato: docs/api/openapi.yaml. DeviceStore.preferences/savePreferences.
import { type DeviceStore, parseNotificationPatch } from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, readJson, send } from "../http.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.notifications`). */
export type NotificationsDeps = {
  store: Pick<DeviceStore, "preferences" | "savePreferences">;
};

// GET /v1/notifications/preferences
export const getNotificationPreferences = operation<"operator">({
  operationId: "getNotificationPreferences",
  method: "GET",
  path: "/notifications/preferences",
  auth: "operator",
  handler: async (ctx) => {
    const { store } = need(ctx.deps.notifications);
    send(ctx, 200, await store.preferences(ctx.caller.operatorId));
  },
});

// PATCH /v1/notifications/preferences
export const updateNotificationPreferences = operation<"operator">({
  operationId: "updateNotificationPreferences",
  method: "PATCH",
  path: "/notifications/preferences",
  auth: "operator",
  handler: async (ctx) => {
    const { store } = need(ctx.deps.notifications);
    const patch = parseNotificationPatch(await readJson(ctx));
    if (typeof patch === "string") throw new V1Error("unprocessable", patch);
    send(ctx, 200, await store.savePreferences(ctx.caller.operatorId, patch));
  },
});

export const notificationsOperations: V1Operation[] = [
  getNotificationPreferences,
  updateNotificationPreferences,
];
