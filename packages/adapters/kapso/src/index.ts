import type { TemplateName, TemplateSender } from "@yacayo/application";

export {
  createKapsoReceiver,
  kapsoChatScope,
  validKapsoSignature,
} from "./receiver.js";
export type { KapsoDecodeResult, KapsoReceiverOptions } from "./receiver.js";

export type KapsoTemplateSenderOptions = {
  apiKey: string;
  phoneNumberId: string;
  recipient: string;
  language: string;
  names: Record<TemplateName, string>;
};

const BASE_URL = "https://api.kapso.ai/meta/whatsapp/v24.0";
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
        const response = await fetch(`${BASE_URL}/${phoneNumberId}/messages`, {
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

export {
  createPatientOptOutDecoder,
  createLoginDecoder,
  createOperatorDecoder,
  operatorDirectory,
  sendKapsoLoginLink,
  sendKapsoText,
} from "./business-access.js";
export { createMediaDownloader } from "./media.js";
