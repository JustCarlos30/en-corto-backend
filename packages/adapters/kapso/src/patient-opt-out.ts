import { type Headers, type InboundPayload, strictJson } from "./http.js";
import { createKapsoReceiver } from "./receiver.js";
import { validKapsoSignature } from "./signature.js";

// Baja de pacientes: solo el texto "BAJA" firmado y reciente.

export function createPatientOptOutDecoder(options: {
  secret: string;
  phoneNumberId: string;
  mode: "preview" | "live";
}) {
  return (raw: Buffer, headers: Headers, now: Date): string | null => {
    if (!validKapsoSignature(raw, headers, options.secret)) return null;
    try {
      const payload = strictJson(raw) as InboundPayload;
      const phone = payload.message?.from;
      if (
        typeof phone !== "string" ||
        // Celular de México en cualquiera de sus formas: 52… o 521….
        !/^521?\d{10}$/.test(phone) ||
        payload.message?.type !== "text"
      )
        return null;
      const decoded = createKapsoReceiver({
        ...options,
        recipient: phone,
      }).decode(raw, headers);
      if (
        decoded.kind !== "reply" ||
        decoded.reply.answer.trim().toUpperCase() !== "BAJA"
      )
        return null;
      const age = now.getTime() - Date.parse(decoded.reply.sentAt);
      return Number.isFinite(age) && age >= -60_000 && age <= 300_000
        ? phone.slice(-10)
        : null;
    } catch {
      return null;
    }
  };
}
