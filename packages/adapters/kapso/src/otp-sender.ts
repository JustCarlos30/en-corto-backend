import type { OtpSender } from "@encorto/application";
import { KAPSO_API } from "./http.js";

// Código para entrar a la app con la plantilla de autenticación de WhatsApp
// (categoría Authentication, botón «copiar código»; docs/api/DECISIONS.md D2).
// Meta exige el código en el cuerpo y en el parámetro del botón. El código
// nunca se registra ni se devuelve.

export type KapsoOtpSenderOptions = {
  apiKey: string;
  phoneNumberId: string;
  language: string;
  /** Nombre de la plantilla aprobada (KAPSO_TEMPLATE_OTP). */
  template: string;
};

const TIMEOUT_MS = 10_000;

export function createKapsoOtpSender(
  options: KapsoOtpSenderOptions,
): OtpSender {
  // Snapshot: quien lo crea no puede cambiar el destino después.
  const { apiKey, phoneNumberId, language, template } = options;
  if (
    !apiKey.trim() ||
    !/^\d+$/.test(phoneNumberId) ||
    !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(language) ||
    !/^[a-z0-9_]{1,512}$/.test(template)
  )
    throw new Error("Invalid Kapso OTP configuration");
  return {
    async send(phone, code) {
      // 10 dígitos de México y 6 dígitos de código; nada más sale.
      if (!/^\d{10}$/.test(phone) || !/^\d{6}$/.test(code)) return "failed";
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const response = await fetch(`${KAPSO_API}/${phoneNumberId}/messages`, {
          method: "POST",
          redirect: "error",
          headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: `52${phone}`,
            type: "template",
            template: {
              name: template,
              language: { code: language },
              components: [
                { type: "body", parameters: [{ type: "text", text: code }] },
                {
                  type: "button",
                  sub_type: "url",
                  index: "0",
                  parameters: [{ type: "text", text: code }],
                },
              ],
            },
          }),
        });
        await response.body?.cancel();
        if (response.ok) return "accepted";
        // 408 y 5xx pueden llegar después de que Meta aceptó el envío.
        return response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408
          ? "failed"
          : "unknown";
      } catch {
        // Nunca expone errores de transporte ni reintenta un POST.
        return "unknown";
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
