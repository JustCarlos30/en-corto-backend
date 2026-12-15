// Dispositivos que reciben push (Expo) y preferencias de notificación.

export type DevicePlatform = "ios" | "android" | "web";

export type Device = {
  id: string;
  operatorId: string;
  businessId: string;
  platform: DevicePlatform;
  /** `ExponentPushToken[...]`; se borra si Expo responde DeviceNotRegistered. */
  expoToken: string;
  /** Sesión de la app que lo registró: al revocarla, el dispositivo se va. */
  sessionId?: string;
  createdAt: string;
};

export const validExpoPushToken = (token: unknown): token is string =>
  typeof token === "string" &&
  /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,200}\]$/.test(token);

/** Qué avisos push quiere la operadora. «¡Ya cayó!» viene encendido. */
export type NotificationPreferences = {
  paymentVerified: boolean;
  planCreated: boolean;
  chatMessage: boolean;
  chargeUpdated: boolean;
  /** Avisos del flujo de cita del paciente (`patient.alert`). */
  patientAlert: boolean;
};

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  paymentVerified: true,
  planCreated: true,
  chatMessage: true,
  chargeUpdated: false,
  patientAlert: true,
};
