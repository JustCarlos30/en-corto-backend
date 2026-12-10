import {
  type OperatorMessage,
  WA_MESSAGE_ID,
  parseOperation,
} from "@yacayo/application";
import { type Headers, type InboundPayload, strictJson } from "./http.js";
import { operatorDirectory } from "./operator-directory.js";
import { createKapsoReceiver } from "./receiver.js";
import { PLAN_BUTTONS } from "./text-sender.js";

// Mensajes de operadores autorizados: comandos, operaciones y medios.

type MediaKind = "audio" | "image" | "document";

// Comandos de texto libres, comparados sin acentos ni mayúsculas.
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

/** Transcripción de Kapso (`message.kapso.transcript.text`), acotada y sin forma libre. */
function kapsoTranscript(
  message: InboundPayload["message"],
): string | undefined {
  const kapso = (message as { kapso?: { transcript?: { text?: unknown } } })
    .kapso;
  const text = kapso?.transcript?.text;
  return typeof text === "string" && text.trim()
    ? text.trim().slice(0, 4096)
    : undefined;
}

export function createOperatorDecoder(options: {
  businessId: string;
  phoneNumberId: string;
  phones: readonly string[];
  secret: string;
  mode: "preview" | "live";
}): (raw: Buffer, headers: Headers, now: Date) => OperatorMessage | null {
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
      const payload = strictJson(raw) as InboundPayload;
      const age = now.getTime() - Date.parse(result.reply.sentAt);
      if (age > 300_000 || age < -60_000) return null;
      if (["audio", "image", "document"].includes(payload.message.type)) {
        const mediaType = payload.message.type as MediaKind;
        const media = payload.message[mediaType] as {
          id: string;
          caption?: unknown;
        };
        const transcript =
          mediaType === "audio" ? kapsoTranscript(payload.message) : undefined;
        return {
          operatorId,
          messageKey: result.reply.messageKey,
          ...waId(payload),
          sentAt: result.reply.sentAt,
          command: "operacion",
          operation: {
            kind: "media",
            mediaId: media.id,
            mediaType,
            caption:
              typeof media.caption === "string"
                ? media.caption.slice(0, 4096)
                : "",
            ...(transcript ? { transcript } : {}),
          },
        };
      }
      // Un botón vale exactamente lo mismo que escribir «Sí» o «No».
      const answer =
        payload.message.type === "text"
          ? result.reply.answer
          : payload.message.type === "interactive" &&
              Object.hasOwn(PLAN_BUTTONS, result.reply.answer)
            ? PLAN_BUTTONS[result.reply.answer as keyof typeof PLAN_BUTTONS]
            : null;
      if (answer === null) return null;
      const text = answer
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .trim()
        .toLowerCase();
      const command = Object.hasOwn(commands, text)
        ? commands[text]
        : undefined;
      // Lo que no es un comando va al asistente conversacional (ADR 0016).
      const free = answer.trim();
      // Un comando mal escrito también va al asistente, que entiende la intención.
      const parsed = command ? null : parseOperation(answer);
      const operation = command
        ? null
        : parsed && parsed.kind !== "help"
          ? parsed
          : free
            ? { kind: "proposal" as const, text: free.slice(0, 4096) }
            : null;
      if (!command && !operation) return null;
      return {
        operatorId,
        messageKey: result.reply.messageKey,
        ...waId(payload),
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
  return (raw: Buffer, headers: Headers, now: Date) => {
    const message = decode(raw, headers, now);
    return message?.command === "entrar"
      ? { operatorId: message.operatorId, messageKey: message.messageKey }
      : null;
  };
}

/** El ID de WhatsApp viaja solo si tiene el formato esperado. */
function waId(payload: InboundPayload): { waMessageId?: string } {
  const id = (payload.message as { id?: unknown }).id;
  return typeof id === "string" && WA_MESSAGE_ID.test(id)
    ? { waMessageId: id }
    : {};
}
