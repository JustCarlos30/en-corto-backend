import type { TemplateName, TemplateSender } from "@encorto/application";
import { KAPSO_API } from "./http.js";

// Envío de plantillas aprobadas al chat de prueba configurado.

export type KapsoTemplateSenderOptions = {
  apiKey: string;
  phoneNumberId: string;
  recipient: string;
  language: string;
  names: Record<TemplateName, string>;
};

const TIMEOUT_MS = 10_000;

function messageId(body: unknown): string | null {
  if (!body || typeof body !== "object" || !("messages" in body)) return null;
  if (!Array.isArray(body.messages)) return null;
  const first: unknown = body.messages[0];
  if (!first || typeof first !== "object" || !("id" in first)) return null;
  return typeof first.id === "string" && first.id.trim().length > 0
    ? first.id
    : null;
}

export function createKapsoTemplateSender(
  options: KapsoTemplateSenderOptions,
): TemplateSender {
  // Snapshot configuration: callers cannot change the destination after creation.
  const { apiKey, phoneNumberId, recipient, language } = options;
  const names = { ...options.names };
  if (
    !/^\d+$/.test(phoneNumberId) ||
    !/^\+?\d{7,15}$/.test(recipient) ||
    !apiKey.trim() ||
    !language.trim() ||
    !names.recordatorio?.trim() ||
    !names.confirmacion?.trim()
  ) {
    throw new Error("Invalid Kapso template configuration");
  }
  return {
    async send(template: TemplateName) {
      if (template !== "recordatorio" && template !== "confirmacion") {
        return { status: "failed" };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const response = await fetch(`${KAPSO_API}/${phoneNumberId}/messages`, {
          method: "POST",
          redirect: "error",
          headers: {
            "X-API-Key": apiKey,
            "Content-Type": "application/json",
          },
          signal: controller.signal,
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: recipient,
            type: "template",
            template: { name: names[template], language: { code: language } },
          }),
        });
        if (!response.ok) {
          // 408 and server failures can occur after the upstream accepted a send.
          const rejected =
            response.status >= 400 &&
            response.status < 500 &&
            response.status !== 408;
          await response.body?.cancel();
          return { status: rejected ? "failed" : "unknown" };
        }
        const id = messageId(await response.json());
        return id
          ? { status: "accepted", providerMessageId: id }
          : { status: "unknown" };
      } catch {
        // Never expose transport errors or provider payloads, nor retry a POST.
        return { status: "unknown" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
