import { createHash } from "node:crypto";
import type { IncomingTestReply } from "@encorto/application";
import {
  type Headers,
  header,
  object,
  phone,
  sameSender,
  strictJson,
} from "./http.js";
import { validKapsoSignature } from "./signature.js";

// Decodifica mensajes entrantes de Kapso firmados para un único chat.

export type KapsoReceiverOptions = {
  secret: string;
  phoneNumberId: string;
  recipient: string;
  mode: "preview" | "live";
  acceptMedia?: boolean;
  /** Respuesta rápida de una plantilla (`type: "button"`): su payload es la respuesta. */
  acceptTemplateButtons?: boolean;
};

export type KapsoDecodeResult =
  | { kind: "invalid"; status: 400 | 401 }
  | { kind: "ignored" }
  | { kind: "reply"; reply: IncomingTestReply };

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hash(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function sentAt(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
  const seconds = Number(value);
  // Keep a positive epoch and a four-digit ISO year, without rounding overflow.
  if (
    !Number.isSafeInteger(seconds) ||
    seconds <= 0 ||
    seconds > 253402300799
  ) {
    return undefined;
  }
  return new Date(seconds * 1000).toISOString();
}

export function kapsoChatScope(
  phoneNumberId: string,
  recipient: string,
  mode: "preview" | "live",
): string {
  const normalized = phone(recipient);
  if (
    !/^\d+$/.test(phoneNumberId) ||
    !normalized ||
    (mode !== "preview" && mode !== "live")
  ) {
    throw new Error("Invalid Kapso receiver configuration");
  }
  return hash("kapso.receiver.v1", phoneNumberId, normalized, mode);
}

export function createKapsoReceiver(options: KapsoReceiverOptions): {
  scope: string;
  decode(raw: Buffer, headers: Headers): KapsoDecodeResult;
} {
  const { secret, phoneNumberId, mode } = options;
  const recipient = phone(options.recipient);
  if (
    !secret.trim() ||
    !/^\d+$/.test(phoneNumberId) ||
    !recipient ||
    (mode !== "preview" && mode !== "live")
  ) {
    throw new Error("Invalid Kapso receiver configuration");
  }
  // Domain-separated, scoped hashes do not depend on the signing secret.
  const scope = kapsoChatScope(phoneNumberId, recipient, mode);
  return {
    scope,
    decode(raw, headers) {
      if (!validKapsoSignature(raw, headers, secret)) {
        return { kind: "invalid", status: 401 };
      }
      const event = header(headers, "x-webhook-event");
      if (!nonempty(event)) return { kind: "invalid", status: 400 };
      if (event !== "whatsapp.message.received") return { kind: "ignored" };
      if (
        header(headers, "x-webhook-payload-version") !== "v2" ||
        Object.keys(headers).some(
          (key) => key.toLowerCase() === "x-webhook-batch",
        )
      ) {
        return { kind: "invalid", status: 400 };
      }
      let parsed: unknown;
      try {
        // Reject invalid UTF-8 rather than silently replacing bytes in answers.
        parsed = strictJson(raw);
      } catch {
        return { kind: "invalid", status: 400 };
      }
      const payload = object(parsed);
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        "batch" in payload ||
        "data" in payload ||
        "batch_info" in payload ||
        !nonempty(payload.phone_number_id)
      ) {
        return { kind: "invalid", status: 400 };
      }
      if (payload.phone_number_id !== phoneNumberId) return { kind: "ignored" };
      const message = object(payload.message);
      const conversation = object(payload.conversation);
      const kapso = object(message.kapso);
      const thread = object(object(conversation.kapso).thread);
      if (
        (conversation.phone_number_id !== undefined &&
          conversation.phone_number_id !== phoneNumberId) ||
        kapso.direction !== "inbound" ||
        (kapso.passive !== undefined && kapso.passive !== false) ||
        (thread.passive !== undefined && thread.passive !== false) ||
        (kapso.origin !== undefined && kapso.origin !== "cloud_api")
      ) {
        return { kind: "ignored" };
      }
      const from = phone(message.from);
      const chat = phone(conversation.phone_number);
      // 52… y 521… del mismo celular de México son el mismo chat.
      if (
        (!from && !chat) ||
        (message.from !== undefined &&
          (!from || !sameSender(from, recipient))) ||
        (conversation.phone_number !== undefined &&
          (!chat || !sameSender(chat, recipient)))
      ) {
        return { kind: "ignored" };
      }
      let answer: unknown;
      if (message.type === "text") {
        answer = object(message.text).body;
      } else if (message.type === "interactive") {
        const interactive = object(message.interactive);
        if (interactive.type !== "button_reply") return { kind: "ignored" };
        answer = object(interactive.button_reply).id;
      } else if (options.acceptTemplateButtons && message.type === "button") {
        answer = object(message.button).payload;
      } else if (
        options.acceptMedia &&
        ["audio", "image", "document"].includes(String(message.type))
      ) {
        const media = object(message[String(message.type)]);
        if (
          typeof media.id !== "string" ||
          !/^[A-Za-z0-9_-]{1,200}$/.test(media.id)
        )
          return { kind: "ignored" };
        answer = "media";
      } else {
        return { kind: "ignored" };
      }
      const timestamp = sentAt(message.timestamp);
      const delivery = header(headers, "x-idempotency-key");
      if (
        !nonempty(message.id) ||
        !timestamp ||
        !nonempty(delivery) ||
        !nonempty(answer)
      ) {
        return { kind: "invalid", status: 400 };
      }
      return {
        kind: "reply",
        reply: {
          scope,
          deliveryKey: hash("kapso.delivery.v1", scope, delivery),
          messageKey: hash("kapso.message.v1", scope, message.id),
          answer,
          sentAt: timestamp,
        },
      };
    },
  };
}
