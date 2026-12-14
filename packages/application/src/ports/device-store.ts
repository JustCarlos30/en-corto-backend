import type {
  Device,
  DevicePlatform,
  NotificationPreferences,
} from "@encorto/domain";

// Dispositivos con push (Expo) y preferencias, por consultorio.

export interface DeviceStore {
  /** Idempotente por `expoToken`: un token se mueve a la operadora que lo registra. */
  register(device: {
    operatorId: string;
    businessId: string;
    platform: DevicePlatform;
    expoToken: string;
    sessionId?: string;
    now: Date;
  }): Promise<Device>;
  /** Borra un dispositivo por su `id` (DELETE /v1/devices/{id}), solo si es de esa operadora. */
  remove(operatorId: string, deviceId: string): Promise<"removed" | "none">;
  /** Sesión cerrada o revocada: sus dispositivos dejan de recibir push. */
  removeForSession(sessionId: string): Promise<void>;
  /** Destinatarias de un evento: una operadora o todo el consultorio. */
  forEvent(businessId: string, operatorId?: string): Promise<Device[]>;
  /** Expo dijo DeviceNotRegistered: el token deja de usarse. */
  invalidate(expoToken: string): Promise<void>;
  preferences(operatorId: string): Promise<NotificationPreferences>;
  savePreferences(
    operatorId: string,
    patch: Partial<NotificationPreferences>,
  ): Promise<NotificationPreferences>;
}

export type PushMessage = {
  to: string;
  title: string;
  body: string;
  /** Datos para abrir la pantalla correcta; solo IDs. */
  data?: Record<string, string>;
};

export type PushTicket =
  | { to: string; status: "ok"; ticketId: string }
  | { to: string; status: "invalid_token" }
  | { to: string; status: "error" };

/** Expo Push API desde el worker (DECISIONS.md, D5). */
export interface PushSender {
  send(messages: PushMessage[]): Promise<PushTicket[]>;
  /**
   * Recibos de tickets ya aceptados (Expo los tiene ~15 min después). Solo
   * importan los `invalid_token`; los ids que falten siguen pendientes.
   */
  receipts?(
    ticketIds: string[],
  ): Promise<{ ticketId: string; status: "ok" | "invalid_token" | "error" }[]>;
}
