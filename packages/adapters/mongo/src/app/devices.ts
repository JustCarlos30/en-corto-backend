import { randomUUID } from "node:crypto";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type Device,
  type DevicePlatform,
  type DeviceStore,
  type NotificationPreferences,
  type TestMode,
} from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";

// Dispositivos con push de Expo y preferencias (docs/api/DECISIONS.md, D5).
// A nivel plataforma con `businessId` en cada documento: el worker reparte
// eventos de todos los consultorios y un token puede cambiar de operadora.
// Nadie borra (los roles de Atlas no tienen REMOVE): quitar un dispositivo lo
// marca con `removedAt` y el índice TTL de `purgeAt` lo purga después.

type DeviceDoc = {
  _id: string;
  mode: TestMode;
  operatorId: string;
  businessId: string;
  platform: DevicePlatform;
  expoToken: string;
  sessionId?: string;
  createdAt: Date;
  updatedAt: Date;
  /** Quitado (cierre de sesión, baja o token inválido); ya no recibe push. */
  removedAt?: Date;
  /** TTL: el servidor purga el documento a esta hora. */
  purgeAt?: Date;
};

type PreferencesDoc = Partial<NotificationPreferences> & {
  /** `${mode}:${operatorId}` */
  _id: string;
  updatedAt: Date;
};

const timeoutMS = 2_000;
const options = { writeConcern: { w: "majority" as const }, timeoutMS };
const MAX_DEVICES = 500;
/** Un dispositivo quitado se purga a los 7 días (TTL). */
const PURGE_MS = 7 * 24 * 60 * 60 * 1000;
const active = { removedAt: { $exists: false } };

const toDevice = (d: DeviceDoc): Device => ({
  id: d._id,
  operatorId: d.operatorId,
  businessId: d.businessId,
  platform: d.platform,
  expoToken: d.expoToken,
  ...(d.sessionId ? { sessionId: d.sessionId } : {}),
  createdAt: d.createdAt.toISOString(),
});

const PREFERENCE_KEYS = Object.keys(
  DEFAULT_NOTIFICATION_PREFERENCES,
) as (keyof NotificationPreferences)[];

const withDefaults = (doc: PreferencesDoc | null): NotificationPreferences => {
  const prefs = { ...DEFAULT_NOTIFICATION_PREFERENCES };
  for (const k of PREFERENCE_KEYS)
    if (typeof doc?.[k] === "boolean") prefs[k] = doc[k] as boolean;
  return prefs;
};

export async function openDeviceStore(
  db: Db,
  mode: TestMode,
): Promise<DeviceStore> {
  const devices = db.collection<DeviceDoc>("app_devices");
  const preferences = db.collection<PreferencesDoc>(
    "app_notification_preferences",
  );
  await Promise.all([
    devices.createIndex({ mode: 1, expoToken: 1 }, { unique: true, timeoutMS }),
    devices.createIndex(
      { mode: 1, businessId: 1, operatorId: 1 },
      { timeoutMS },
    ),
    devices.createIndex(
      { mode: 1, sessionId: 1 },
      {
        partialFilterExpression: { sessionId: { $type: "string" } },
        timeoutMS,
      },
    ),
    devices.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0, timeoutMS }),
  ]);
  /** Marca como quitados los dispositivos del filtro (sin REMOVE). */
  const retire = (filter: Record<string, unknown>) => {
    const now = new Date();
    return devices.updateMany(
      { ...filter, ...active },
      {
        $set: { removedAt: now, purgeAt: new Date(now.getTime() + PURGE_MS) },
      },
      options,
    );
  };
  const prefId = (operatorId: string) => `${mode}:${operatorId}`;

  const upsert = (d: Parameters<DeviceStore["register"]>[0]) =>
    devices.findOneAndUpdate(
      { mode, expoToken: d.expoToken },
      {
        $set: {
          operatorId: d.operatorId,
          businessId: d.businessId,
          platform: d.platform,
          updatedAt: d.now,
          ...(d.sessionId ? { sessionId: d.sessionId } : {}),
        },
        // Volver a registrar un token quitado lo reactiva.
        $unset: {
          removedAt: "",
          purgeAt: "",
          ...(d.sessionId ? {} : { sessionId: "" }),
        },
        $setOnInsert: { _id: randomUUID(), createdAt: d.now },
      },
      { ...options, upsert: true, returnDocument: "after" },
    );

  return {
    async register(d) {
      let doc: DeviceDoc | null;
      try {
        doc = await upsert(d);
      } catch (error) {
        // Dos registros simultáneos del mismo token: el segundo actualiza.
        if (!(error instanceof MongoServerError) || error.code !== 11000)
          throw error;
        doc = await upsert(d);
      }
      if (!doc) throw new Error("Device registration failed");
      return toDevice(doc);
    },
    async remove(operatorId, deviceId) {
      const result = await retire({ _id: deviceId, mode, operatorId });
      return result.modifiedCount === 1 ? "removed" : "none";
    },
    async removeForSession(sessionId) {
      await retire({ mode, sessionId });
    },
    async forEvent(businessId, operatorId) {
      const docs = await devices
        .find(
          {
            mode,
            businessId,
            ...(operatorId ? { operatorId } : {}),
            ...active,
          },
          { timeoutMS },
        )
        .limit(MAX_DEVICES)
        .toArray();
      return docs.map(toDevice);
    },
    async invalidate(expoToken) {
      await retire({ mode, expoToken });
    },
    async preferences(operatorId) {
      return withDefaults(
        await preferences.findOne({ _id: prefId(operatorId) }, { timeoutMS }),
      );
    },
    async savePreferences(operatorId, patch) {
      const set: Partial<NotificationPreferences> = {};
      for (const k of PREFERENCE_KEYS)
        if (typeof patch[k] === "boolean") set[k] = patch[k];
      const doc = await preferences.findOneAndUpdate(
        { _id: prefId(operatorId) },
        { $set: { ...set, updatedAt: new Date() } },
        { ...options, upsert: true, returnDocument: "after" },
      );
      return withDefaults(doc);
    },
  };
}
