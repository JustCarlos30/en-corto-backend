import { randomUUID } from "node:crypto";
import {
  OTP_MAX_ATTEMPTS,
  OTP_MS,
  OTP_RESEND_MS,
  type OtpCheck,
  type OtpStore,
  type TestMode,
} from "@encorto/application";
import { type Db, MongoServerError } from "mongodb";

// Códigos de WhatsApp para entrar a la app (docs/api/DECISIONS.md, D2). Un
// documento por teléfono y modo: un pedido nuevo reemplaza al anterior (el
// código viejo deja de servir). Solo se guarda el HMAC del código.

type OtpDoc = {
  /** `${mode}:${phone}` */
  _id: string;
  mode: TestMode;
  phone: string;
  requestId: string;
  status: "queued" | "processing" | "issued" | "used";
  createdAt: Date;
  claimedAt?: Date;
  codeHash?: string;
  expiresAt?: Date;
  attempts: number;
  /** TTL: nada queda más de un día. */
  purgeAt: Date;
};

/** El worker solo manda pedidos recientes: un código tardío confunde. */
const CLAIM_MS = 60_000;
const RETENTION_MS = 24 * 60 * 60_000;
const DIGEST = /^[a-f0-9]{64}$/;
const timeoutMS = 2_000;
const options = { writeConcern: { w: "majority" as const }, timeoutMS };

export async function openOtpStore(db: Db, mode: TestMode): Promise<OtpStore> {
  const codes = db.collection<OtpDoc>("app_otp");
  await Promise.all([
    codes.createIndex({ requestId: 1 }, { unique: true, timeoutMS }),
    codes.createIndex({ mode: 1, status: 1, createdAt: 1 }, { timeoutMS }),
    codes.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0, timeoutMS }),
  ]);
  const key = (phone: string) => `${mode}:${phone}`;
  return {
    async request(phone, now) {
      if (!/^\d{10}$/.test(phone)) throw new Error("Invalid OTP phone");
      const requestId = randomUUID();
      try {
        // Reemplaza solo si el anterior ya tiene más de OTP_RESEND_MS; si no,
        // el upsert choca con el _id existente y se responde «espera».
        await codes.updateOne(
          {
            _id: key(phone),
            createdAt: { $lte: new Date(now.getTime() - OTP_RESEND_MS) },
          },
          {
            $set: {
              mode,
              phone,
              requestId,
              status: "queued",
              createdAt: now,
              attempts: 0,
              purgeAt: new Date(now.getTime() + RETENTION_MS),
            },
            $unset: { codeHash: "", expiresAt: "", claimedAt: "" },
          },
          { ...options, upsert: true },
        );
        return { status: "queued", requestId };
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000)
          throw error;
        const prev = await codes.findOne(
          { _id: key(phone) },
          { timeoutMS, projection: { createdAt: 1 } },
        );
        const wait = prev
          ? prev.createdAt.getTime() + OTP_RESEND_MS - now.getTime()
          : 1_000;
        return {
          status: "throttled",
          retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)),
        };
      }
    },
    async claim(now) {
      const doc = await codes.findOneAndUpdate(
        {
          mode,
          status: "queued",
          createdAt: { $gt: new Date(now.getTime() - CLAIM_MS), $lte: now },
        },
        { $set: { status: "processing", claimedAt: now } },
        { ...options, sort: { createdAt: 1 }, returnDocument: "after" },
      );
      return doc ? { requestId: doc.requestId, phone: doc.phone } : null;
    },
    async issue(requestId, codeHash, now, expiresAt) {
      const ttl = expiresAt.getTime() - now.getTime();
      if (!DIGEST.test(codeHash) || ttl <= 0 || ttl > OTP_MS) return false;
      const result = await codes.updateOne(
        {
          mode,
          requestId,
          status: { $in: ["queued", "processing"] },
          createdAt: { $gt: new Date(now.getTime() - CLAIM_MS) },
        },
        { $set: { status: "issued", codeHash, expiresAt, attempts: 0 } },
        options,
      );
      return result.modifiedCount === 1;
    },
    async verify(phone, codeHash, now): Promise<OtpCheck> {
      if (!/^\d{10}$/.test(phone) || !DIGEST.test(codeHash))
        return { status: "expired" };
      const live = {
        _id: key(phone),
        status: "issued" as const,
        expiresAt: { $gt: now },
        attempts: { $lt: OTP_MAX_ATTEMPTS },
      };
      // Consumir es atómico: el mismo código no abre dos sesiones.
      const used = await codes.findOneAndUpdate(
        { ...live, codeHash },
        { $set: { status: "used" }, $unset: { codeHash: "" } },
        options,
      );
      if (used) return { status: "ok" };
      const failed = await codes.findOneAndUpdate(
        live,
        { $inc: { attempts: 1 } },
        { ...options, returnDocument: "after" },
      );
      if (failed)
        return {
          status: "invalid",
          attemptsLeft: Math.max(0, OTP_MAX_ATTEMPTS - failed.attempts),
        };
      const doc = await codes.findOne({ _id: key(phone) }, { timeoutMS });
      return doc?.status === "issued" &&
        doc.expiresAt &&
        doc.expiresAt > now &&
        doc.attempts >= OTP_MAX_ATTEMPTS
        ? { status: "locked" }
        : { status: "expired" };
    },
  };
}
