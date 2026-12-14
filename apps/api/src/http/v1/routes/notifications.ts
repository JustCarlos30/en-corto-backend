// /v1 · Preferencias de avisos push.
// Contrato: docs/api/openapi.yaml. DeviceStore.preferences/savePreferences.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.notifications`); las define quien lo implemente. */
export type NotificationsDeps = Record<string, never>;

// GET /v1/notifications/preferences
export const getNotificationPreferences = operation<"operator">({
  operationId: "getNotificationPreferences",
  method: "GET",
  path: "/notifications/preferences",
  auth: "operator",
  handler: async () => notImplemented(),
});

// PATCH /v1/notifications/preferences
export const updateNotificationPreferences = operation<"operator">({
  operationId: "updateNotificationPreferences",
  method: "PATCH",
  path: "/notifications/preferences",
  auth: "operator",
  handler: async () => notImplemented(),
});

export const notificationsOperations: V1Operation[] = [
  getNotificationPreferences,
  updateNotificationPreferences,
];
