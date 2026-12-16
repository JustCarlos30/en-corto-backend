import {
  PATIENT_BUTTON_ID,
  type PatientInput,
  WA_MESSAGE_ID,
} from "@encorto/application";
import { type Headers, type InboundPayload, strictJson } from "./http.js";
import { createKapsoReceiver } from "./receiver.js";
import { validKapsoSignature } from "./signature.js";

// Mensajes de pacientes (números mexicanos): texto, botón de un mensaje
// interactivo, respuesta rápida de plantilla o un archivo (imagen, documento
// o audio, D36: solo que llegó; nunca el archivo ni su pie de foto). Solo
// firmados y recientes.
// Si el paciente tiene una cita abierta lo decide la API, no este decodificador.

/** Archivos que acepta el receptor de Kapso (`acceptMedia`). */
const MEDIA = ["image", "document", "audio"];

type PatientDecoded = {
  /** 10 dígitos, sin lada de país. */
  phone: string;
  messageKey: string;
  input: PatientInput;
  /**
   * Id de WhatsApp del mensaje (`wamid…`), solo para marcarlo como leído
   * desde nuestro número (D28). Ausente si no tiene una forma segura.
   */
  waMessageId?: string;
};

export function createPatientDecoder(options: {
  secret: string;
  phoneNumberId: string;
  mode: "preview" | "live";
}) {
  return (raw: Buffer, headers: Headers, now: Date): PatientDecoded | null => {
    if (!validKapsoSignature(raw, headers, options.secret)) return null;
    try {
      const payload = strictJson(raw) as InboundPayload;
      const from = payload.message?.from;
      const type = payload.message?.type;
      if (
        typeof from !== "string" ||
        // Celular de México en cualquiera de sus formas: 52… o 521….
        !/^521?\d{10}$/.test(from) ||
        !["text", "interactive", "button", ...MEDIA].includes(String(type))
      )
        return null;
      const decoded = createKapsoReceiver({
        ...options,
        recipient: from,
        acceptTemplateButtons: true,
        acceptMedia: true,
      }).decode(raw, headers);
      if (decoded.kind !== "reply") return null;
      const age = now.getTime() - Date.parse(decoded.reply.sentAt);
      if (!Number.isFinite(age) || age < -60_000 || age > 300_000) return null;
      const answer = decoded.reply.answer;
      let input: PatientInput;
      if (MEDIA.includes(String(type))) {
        input = { kind: "media" };
      } else if (type === "text") {
        const text = answer.trim();
        if (!text) return null;
        input = { kind: "text", text: text.slice(0, 1000) };
      } else {
        if (!PATIENT_BUTTON_ID.test(answer)) return null;
        input = { kind: "button", id: answer };
      }
      const waMessageId = payload.message.id;
      return {
        phone: from.slice(-10),
        messageKey: decoded.reply.messageKey,
        input,
        ...(typeof waMessageId === "string" && WA_MESSAGE_ID.test(waMessageId)
          ? { waMessageId }
          : {}),
      };
    } catch {
      return null;
    }
  };
}
