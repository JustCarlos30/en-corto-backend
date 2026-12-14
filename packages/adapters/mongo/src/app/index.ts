import type {
  AppSessionStore,
  DeviceStore,
  OtpStore,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";
import { openDeviceStore } from "./devices.js";
import { type RateRule, openAppLimiter } from "./limiter.js";
import { openOtpStore } from "./otp.js";
import { openAppSessionStore } from "./sessions.js";

// Stores de la app (API v1) a nivel plataforma: sesiones, códigos, push y topes.

export type AppStores = {
  /** Sesiones de la app (`app_sessions`, D1). */
  openAppSessionStore: () => Promise<AppSessionStore>;
  /** Códigos de WhatsApp (`app_otp`, D2). */
  openOtpStore: () => Promise<OtpStore>;
  /** Dispositivos de push y preferencias (`app_devices`, D5). */
  openDeviceStore: () => Promise<DeviceStore>;
  /** Topes por ventana (`app_rate_limits`, D3); la llave va como HMAC. */
  openAppLimiter: (
    secret: string,
    rules?: Readonly<Record<string, readonly RateRule[]>>,
  ) => Promise<(bucket: string, key: string, now: Date) => Promise<number>>;
};

/** Memoiza cada apertura (índices una vez) y reintenta si falló. */
function once<T>(open: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= open().catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}

export function appStores(db: Db, tenant?: { mode: TestMode }): AppStores {
  const mode = () => {
    if (!tenant) throw new Error("Business required");
    return tenant.mode;
  };
  return {
    openAppSessionStore: once(async () => openAppSessionStore(db, mode())),
    openOtpStore: once(async () => openOtpStore(db, mode())),
    openDeviceStore: once(async () => openDeviceStore(db, mode())),
    openAppLimiter: async (secret, rules) =>
      openAppLimiter(db, mode(), secret, rules),
  };
}
