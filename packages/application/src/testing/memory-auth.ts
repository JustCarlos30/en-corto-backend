// Fakes en memoria de OtpStore y DeviceStore, solo para pruebas. Imitan el
// contrato (un código por teléfono, intentos, reenvío), no Mongo.
import { randomUUID } from "node:crypto";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type Device,
  type NotificationPreferences,
  OTP_MAX_ATTEMPTS,
  OTP_MS,
  OTP_RESEND_MS,
} from "@encorto/domain";
import type { DeviceStore } from "../ports/device-store.js";
import type { OtpStore } from "../ports/otp-store.js";

type OtpRow = {
  requestId: string;
  phone: string;
  status: "queued" | "processing" | "issued" | "used";
  createdAt: number;
  codeHash?: string;
  expiresAt?: number;
  attempts: number;
};

const CLAIM_MS = 60_000;

export function memoryOtp(): OtpStore & { rows: Map<string, OtpRow> } {
  const rows = new Map<string, OtpRow>();
  return {
    rows,
    async request(phone, now) {
      const prev = rows.get(phone);
      const wait = prev ? prev.createdAt + OTP_RESEND_MS - now.getTime() : 0;
      if (wait > 0)
        return {
          status: "throttled",
          retryAfterSeconds: Math.ceil(wait / 1000),
        };
      const requestId = randomUUID();
      rows.set(phone, {
        requestId,
        phone,
        status: "queued",
        createdAt: now.getTime(),
        attempts: 0,
      });
      return { status: "queued", requestId };
    },
    async claim(now) {
      for (const r of rows.values())
        if (r.status === "queued" && now.getTime() - r.createdAt < CLAIM_MS) {
          r.status = "processing";
          return { requestId: r.requestId, phone: r.phone };
        }
      return null;
    },
    async issue(requestId, codeHash, now, expiresAt) {
      const r = [...rows.values()].find((x) => x.requestId === requestId);
      if (
        !r ||
        (r.status !== "queued" && r.status !== "processing") ||
        expiresAt.getTime() - now.getTime() > OTP_MS ||
        expiresAt <= now
      )
        return false;
      Object.assign(r, {
        status: "issued",
        codeHash,
        expiresAt: expiresAt.getTime(),
      });
      return true;
    },
    async verify(phone, codeHash, now) {
      const r = rows.get(phone);
      if (!r || r.status !== "issued" || (r.expiresAt ?? 0) <= now.getTime())
        return { status: "expired" };
      if (r.attempts >= OTP_MAX_ATTEMPTS) return { status: "locked" };
      if (r.codeHash === codeHash) {
        r.status = "used";
        return { status: "ok" };
      }
      r.attempts += 1;
      return { status: "invalid", attemptsLeft: OTP_MAX_ATTEMPTS - r.attempts };
    },
  };
}

export function memoryDevices(): DeviceStore & {
  devices: Device[];
  prefs: Map<string, NotificationPreferences>;
} {
  const devices: Device[] = [];
  const prefs = new Map<string, NotificationPreferences>();
  return {
    devices,
    prefs,
    async register(d) {
      const found = devices.find((x) => x.expoToken === d.expoToken);
      if (found) {
        const { sessionId: _, ...rest } = found;
        const moved: Device = {
          ...rest,
          operatorId: d.operatorId,
          businessId: d.businessId,
          platform: d.platform,
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
        };
        devices[devices.indexOf(found)] = moved;
        return { ...moved };
      }
      const device: Device = {
        id: randomUUID(),
        operatorId: d.operatorId,
        businessId: d.businessId,
        platform: d.platform,
        expoToken: d.expoToken,
        ...(d.sessionId ? { sessionId: d.sessionId } : {}),
        createdAt: d.now.toISOString(),
      };
      devices.push(device);
      return { ...device };
    },
    async remove(operatorId, deviceId) {
      const i = devices.findIndex(
        (x) => x.id === deviceId && x.operatorId === operatorId,
      );
      if (i < 0) return "none";
      devices.splice(i, 1);
      return "removed";
    },
    async removeForSession(sessionId) {
      for (let i = devices.length - 1; i >= 0; i--)
        if (devices[i]?.sessionId === sessionId) devices.splice(i, 1);
    },
    async forEvent(businessId, operatorId) {
      return devices.filter(
        (x) =>
          x.businessId === businessId &&
          (operatorId === undefined || x.operatorId === operatorId),
      );
    },
    async invalidate(expoToken) {
      const i = devices.findIndex((x) => x.expoToken === expoToken);
      if (i >= 0) devices.splice(i, 1);
    },
    async preferences(operatorId) {
      return { ...(prefs.get(operatorId) ?? DEFAULT_NOTIFICATION_PREFERENCES) };
    },
    async savePreferences(operatorId, patch) {
      const next = {
        ...(prefs.get(operatorId) ?? DEFAULT_NOTIFICATION_PREFERENCES),
        ...patch,
      };
      prefs.set(operatorId, next);
      return { ...next };
    },
  };
}
