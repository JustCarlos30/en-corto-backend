import type {
  PatientMessage,
  PatientSender,
  PatientTemplate,
} from "@encorto/application";
import { KAPSO_API } from "./http.js";
import { postKapso } from "./text-sender.js";

// Envíos al paciente: texto con botones, imagen del QR y plantillas con
// variables y respuestas rápidas. El teléfono llega con 10 dígitos.

const MAX_IMAGE_BYTES = 1_000_000;

export function createKapsoPatientSender(options: {
  apiKey: string;
  phoneNumberId: string;
  language: string;
  /** Nombres de las plantillas aprobadas en Kapso; vacío = no configurada. */
  templates: Partial<Record<PatientTemplate, string>>;
}): PatientSender {
  const { apiKey, phoneNumberId, language } = options;
  const templates = { ...options.templates };
  const to = (phone: string) => {
    if (!/^\d{10}$/.test(phone)) throw new Error("Invalid patient phone");
    return `52${phone}`;
  };
  return {
    async send(phone, message: PatientMessage) {
      const buttons = (message.buttons ?? []).slice(0, 3);
      if (buttons.length === 0 || message.text.length > 1024) {
        await postKapso(apiKey, phoneNumberId, to(phone), {
          type: "text",
          text: { body: message.text, preview_url: false },
        });
        return;
      }
      await postKapso(apiKey, phoneNumberId, to(phone), {
        type: "interactive",
        interactive: {
          type: "button",
          body: { text: message.text },
          action: {
            buttons: buttons.map((b) => ({
              type: "reply",
              reply: { id: b.id, title: b.title.slice(0, 20) },
            })),
          },
        },
      });
    },
    async sendImage(phone, pngBase64, caption) {
      const bytes = Buffer.from(pngBase64, "base64");
      if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES)
        throw new Error("Invalid image");
      // Sube la imagen a WhatsApp y la manda por su id (no hay URL pública).
      const form = new FormData();
      form.append("messaging_product", "whatsapp");
      form.append("type", "image/png");
      form.append(
        "file",
        new Blob([new Uint8Array(bytes)], { type: "image/png" }),
        "codi-qr.png",
      );
      const response = await fetch(`${KAPSO_API}/${phoneNumberId}/media`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
        headers: { "X-API-Key": apiKey },
        body: form,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Media upload failed");
      }
      const data = (await response.json()) as { id?: unknown };
      if (
        typeof data.id !== "string" ||
        !/^[A-Za-z0-9_-]{1,200}$/.test(data.id)
      )
        throw new Error("Media upload failed");
      await postKapso(apiKey, phoneNumberId, to(phone), {
        type: "image",
        image: { id: data.id, caption: caption.slice(0, 1024) },
      });
    },
    hasTemplate(name) {
      return Boolean(templates[name]?.trim());
    },
    async sendTemplate(phone, name, params, buttons) {
      const template = templates[name]?.trim();
      if (!template) return false;
      await postKapso(apiKey, phoneNumberId, to(phone), {
        type: "template",
        template: {
          name: template,
          language: { code: language },
          components: [
            {
              type: "body",
              parameters: params.map((text) => ({
                type: "text",
                // WhatsApp no acepta saltos de línea ni tabs en variables.
                text: text.replace(/[\n\t]+/g, " ").slice(0, 200),
              })),
            },
            ...buttons.map((payload, index) => ({
              type: "button",
              sub_type: "quick_reply",
              index: String(index),
              parameters: [{ type: "payload", payload }],
            })),
          ],
        },
      });
      return true;
    },
  };
}
