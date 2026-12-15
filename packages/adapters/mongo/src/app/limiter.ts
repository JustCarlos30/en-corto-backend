import { createHmac } from "node:crypto";
import type { TestMode } from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";

// Topes de la API v1 (docs/api/DECISIONS.md, D3): contador por ventana fija en
// Mongo, como `reserveExchange`. La llave (teléfono, IP, operadora, sesión)
// nunca se guarda en claro: va como HMAC con APP_RATE_SECRET.

export type RateRule = { windowMs: number; max: number };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Tabla D3. Un bucket desconocido usa `default`. */
export const APP_RATE_RULES: Readonly<Record<string, readonly RateRule[]>> = {
  "otp.phone": [
    { windowMs: MINUTE, max: 1 },
    { windowMs: HOUR, max: 5 },
  ],
  "otp.ip": [{ windowMs: HOUR, max: 20 }],
  "otp.verify": [{ windowMs: HOUR, max: 10 }],
  refresh: [{ windowMs: MINUTE, max: 30 }],
  "google.exchange": [{ windowMs: MINUTE, max: 30 }],
  // Entrar con correo, solo usuarios de prueba (D23): por IP y por correo.
  "password.ip": [
    { windowMs: MINUTE, max: 20 },
    { windowMs: HOUR, max: 100 },
  ],
  "password.email": [
    { windowMs: MINUTE, max: 5 },
    { windowMs: HOUR, max: 30 },
  ],
  chat: [{ windowMs: MINUTE, max: 20 }],
  "plans.create": [{ windowMs: MINUTE, max: 30 }],
  default: [{ windowMs: MINUTE, max: 300 }],
};

type WindowDoc = { _id: string; count: number; purgeAt: Date };

/**
 * `limiter(bucket, key, now)` → 0 si se permite; si no, segundos hasta que
 * abra la ventana más lenta que se pasó. Cada intento cuenta, también los
 * rechazados (dentro de su ventana fija).
 */
export async function openAppLimiter(
  db: Db,
  mode: TestMode,
  secret: string,
  rules: Readonly<Record<string, readonly RateRule[]>> = APP_RATE_RULES,
): Promise<(bucket: string, key: string, now: Date) => Promise<number>> {
  if (Buffer.byteLength(secret) < 16) throw new Error("Invalid rate secret");
  const windows = db.collection<WindowDoc>("app_rate_limits");
  await windows.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 });
  const fallback = rules.default ?? APP_RATE_RULES.default ?? [];
  return async (bucket, key, now) => {
    if (
      !/^[a-z.]{1,32}$/.test(bucket) ||
      !key ||
      !Number.isFinite(now.getTime())
    )
      throw new Error("Invalid rate limit key");
    const digest = createHmac("sha256", secret)
      .update(JSON.stringify(["encorto.app.rate.v1", bucket, key]))
      .digest("hex");
    let wait = 0;
    for (const rule of rules[bucket] ?? fallback) {
      const index = Math.floor(now.getTime() / rule.windowMs);
      const end = (index + 1) * rule.windowMs;
      const id = `${mode}:${bucket}:${rule.windowMs}:${index}:${digest}`;
      const bump = () =>
        windows.findOneAndUpdate(
          { _id: id },
          {
            $inc: { count: 1 },
            $setOnInsert: { purgeAt: new Date(end + MINUTE) },
          },
          { upsert: true, returnDocument: "after" },
        );
      let doc: WindowDoc | null;
      try {
        doc = await bump();
      } catch (error) {
        // Dos primeras peticiones simultáneas: la segunda ya encuentra el doc.
        if (!(error instanceof MongoServerError) || error.code !== 11000)
          throw error;
        doc = await bump();
      }
      if ((doc?.count ?? 0) > rule.max)
        wait = Math.max(wait, Math.ceil((end - now.getTime()) / 1000));
    }
    return wait;
  };
}
