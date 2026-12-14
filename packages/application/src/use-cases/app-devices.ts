import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type Device,
  type DevicePlatform,
  type NotificationPreferences,
  validExpoPushToken,
} from "@encorto/domain";
import type { DeviceStore } from "../ports/device-store.js";

// Dispositivos con push y preferencias (docs/api/DECISIONS.md, D5). El api
// solo registra; el worker manda.

const PLATFORMS: readonly DevicePlatform[] = ["ios", "android", "web"];

/** Dispositivo para la app: nunca devuelve el token de Expo. */
export const appDevice = (d: Device) => ({
  id: d.id,
  platform: d.platform,
  createdAt: d.createdAt,
});

export async function registerAppDevice(
  devices: DeviceStore,
  caller: {
    operatorId: string;
    businessId: string;
    sessionId?: string;
  },
  input: Record<string, unknown>,
  now: Date,
): Promise<
  | { status: "ok"; device: ReturnType<typeof appDevice> }
  | { status: "invalid"; message: string }
> {
  if (Object.keys(input).some((k) => k !== "expoToken" && k !== "platform"))
    return { status: "invalid", message: "Revisa los datos." };
  if (!validExpoPushToken(input.expoToken))
    return { status: "invalid", message: "Token de push inválido." };
  const platform = input.platform;
  if (!PLATFORMS.includes(platform as DevicePlatform))
    return { status: "invalid", message: "Plataforma inválida." };
  const device = await devices.register({
    operatorId: caller.operatorId,
    businessId: caller.businessId,
    platform: platform as DevicePlatform,
    expoToken: input.expoToken,
    ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
    now,
  });
  return { status: "ok", device: appDevice(device) };
}

const PREFERENCE_KEYS = Object.keys(
  DEFAULT_NOTIFICATION_PREFERENCES,
) as (keyof NotificationPreferences)[];

/** Cambio parcial de preferencias: al menos una llave conocida, solo booleanos. */
export function parseNotificationPatch(
  input: Record<string, unknown>,
): Partial<NotificationPreferences> | string {
  const keys = Object.keys(input);
  if (keys.length === 0) return "Manda al menos una preferencia.";
  const patch: Partial<NotificationPreferences> = {};
  for (const key of keys) {
    if (!PREFERENCE_KEYS.includes(key as keyof NotificationPreferences))
      return "Preferencia desconocida.";
    const value = input[key];
    if (typeof value !== "boolean") return "Cada preferencia es sí o no.";
    patch[key as keyof NotificationPreferences] = value;
  }
  return patch;
}
