import { createHash } from "node:crypto";
import { type OperatorMessage, parseOperation } from "@yacayo/application";
import { createKapsoReceiver, validKapsoSignature } from "./receiver.js";

export function operatorDirectory(
  businessId: string,
  phoneNumberId: string,
  phones: readonly string[],
): Map<string, string> {
  if (
    !businessId.trim() ||
    !/^\d+$/.test(phoneNumberId) ||
    phones.length > 16
  ) {
    throw new Error("Invalid business access configuration");
  }
  const directory = new Map<string, string>();
  for (const value of phones) {
    if (!/^\+?\d{7,15}$/.test(value)) {
      throw new Error("Invalid business access configuration");
    }
    const phone = value.replace(/^\+/, "");
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          "kapso.business.operator.v1",
          businessId,
          phoneNumberId,
          phone,
        ]),
      )
      .digest("hex");
    directory.set(id, phone);
  }
  return directory;
}

export function createOperatorDecoder(options: {
  businessId: string;
  phoneNumberId: string;
  phones: readonly string[];
  secret: string;
  mode: "preview" | "live";
}): (
  raw: Buffer,
  headers: Record<string, string | string[] | undefined>,
  now: Date,
) => OperatorMessage | null {
  // Build once and snapshot the entire allowlist, never identities from the payload.
  const receivers = [
    ...operatorDirectory(
      options.businessId,
      options.phoneNumberId,
      options.phones,
    ),
  ].map(([operatorId, recipient]) => ({
    operatorId,
    receiver: createKapsoReceiver({ ...options, recipient, acceptMedia: true }),
  }));
  // Also validate signing configuration for an empty allowlist.
  if (
    !options.secret.trim() ||
    (options.mode !== "preview" && options.mode !== "live")
  ) {
    throw new Error("Invalid business access configuration");
  }
  return (raw, headers, now) => {
    if (!Number.isFinite(now.getTime())) return null;
    for (const { operatorId, receiver } of receivers) {
      const result = receiver.decode(raw, headers);
      if (result.kind !== "reply") continue;
      // Inspect the authenticated payload, not the receiver's button/text abstraction.
      const payload = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(raw),
      );
      const age = now.getTime() - Date.parse(result.reply.sentAt);
      if (age > 300_000 || age < -60_000) return null;
      if (["audio", "image", "document"].includes(payload.message.type)) {
        const media = payload.message[payload.message.type];
        return {
          operatorId,
          messageKey: result.reply.messageKey,
          sentAt: result.reply.sentAt,
          command: "operacion",
          operation: {
            kind: "media",
            mediaId: media.id,
            mediaType: payload.message.type,
            caption:
              typeof media.caption === "string"
                ? media.caption.slice(0, 4096)
                : "",
          },
        };
      }
      if (payload.message.type !== "text") return null;
      const text = result.reply.answer
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .trim()
        .toLowerCase();
      const commands: Readonly<Record<string, OperatorMessage["command"]>> = {
        entrar: "entrar",
        ayuda: "ayuda",
        uso: "uso",
        recordatorio: "recordatorio",
        "pedir recordatorio": "recordatorio",
        confirmacion: "confirmacion",
        "pedir confirmacion": "confirmacion",
        "ultima-respuesta": "ultima-respuesta",
        "ultima respuesta": "ultima-respuesta",
        salir: "salir",
      };
      const command = Object.hasOwn(commands, text)
        ? commands[text]
        : undefined;
      const operation = command ? null : parseOperation(result.reply.answer);
      if (!command && !operation) return null;
      return {
        operatorId,
        messageKey: result.reply.messageKey,
        sentAt: result.reply.sentAt,
        command: command ?? "operacion",
        ...(operation ? { operation } : {}),
      };
    }
    return null;
  };
}

export function createLoginDecoder(
  options: Parameters<typeof createOperatorDecoder>[0],
) {
  const decode = createOperatorDecoder(options);
  return (
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
    now: Date,
  ) => {
    const message = decode(raw, headers, now);
    return message?.command === "entrar"
      ? { operatorId: message.operatorId, messageKey: message.messageKey }
      : null;
  };
}

export async function sendKapsoLoginLink(
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  url: string,
): Promise<void> {
  try {
    await sendKapsoText(
      apiKey,
      phoneNumberId,
      phone,
      `Entra a tu negocio con este enlace de acceso: ${url}`,
    );
  } catch {
    throw new Error("Business login delivery failed");
  }
}

export async function sendKapsoText(
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  text: string,
): Promise<void> {
  if (
    !apiKey.trim() ||
    !/^\d+$/.test(phoneNumberId) ||
    !/^\+?\d{7,15}$/.test(phone)
  ) {
    throw new Error("Business text delivery failed");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(
      `https://api.kapso.ai/meta/whatsapp/v24.0/${phoneNumberId}/messages`,
      {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: phone.replace(/^\+/, ""),
          type: "text",
          text: {
            body: text,
            preview_url: false,
          },
        }),
      },
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error();
  } catch {
    throw new Error("Business text delivery failed");
  } finally {
    clearTimeout(timer);
  }
}

export function createPatientOptOutDecoder(options: {
  secret: string;
  phoneNumberId: string;
  mode: "preview" | "live";
}) {
  return (
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
    now: Date,
  ): string | null => {
    if (!validKapsoSignature(raw, headers, options.secret)) return null;
    try {
      const payload = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(raw),
      );
      const phone = payload.message?.from;
      if (
        typeof phone !== "string" ||
        !/^52\d{10}$/.test(phone) ||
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
        ? phone.slice(2)
        : null;
    } catch {
      return null;
    }
  };
}
