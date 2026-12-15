import {
  type OperatorMessage,
  parseOperation,
  WA_MESSAGE_ID,
} from "@encorto/application";
import {
  type Headers,
  type InboundPayload,
  mexicanForms,
  strictJson,
} from "./http.js";
import { operatorDirectory } from "./operator-directory.js";
import { createKapsoReceiver } from "./receiver.js";
import {
  GOOGLE_BUTTONS,
  GOOGLE_PROMPT_BUTTON,
  PLAN_BUTTONS,
} from "./text-sender.js";

// Mensajes de operadores autorizados: comandos, operaciones y medios.

const BUTTONS = { ...PLAN_BUTTONS, ...GOOGLE_BUTTONS } as const;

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
  /** Acepta también números desconocidos (prospectos, ADR 0017). */
  open?: boolean;
  /** operatorId sobre el número canónico (API_V1=on; ver operatorDirectory). */
  canonical?: boolean;
  /**
   * ¿Este operatorId ya es una cuenta? Con un celular de México que llega
   * como `52…` pero se dio de alta como `521…` (o al revés), se usa la forma
   * que ya tiene cuenta para no tratarla como un número desconocido.
   */
  known?: (operatorId: string) => boolean;
}): (raw: Buffer, headers: Headers, now: Date) => OperatorMessage | null {
  const canonical = { canonical: options.canonical === true };
  // Build once and snapshot the entire allowlist, never identities from the payload.
  const receivers = [
    ...operatorDirectory(
      options.businessId,
      options.phoneNumberId,
      options.phones,
      canonical,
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
  const fixed = new Set(receivers.map((r) => r.operatorId));
  // Un receptor para el remitente del payload; la firma la valida el receptor.
  const sender = (raw: Buffer) => {
    if (!options.open) return [];
    try {
      const payload = strictJson(raw) as InboundPayload;
      const from = String(payload.message?.from ?? "").replace(/^\+/, "");
      if (!/^[1-9]\d{6,14}$/.test(from)) return [];
      // 52… y 521… del mismo celular: la forma con cuenta gana; si ninguna
      // la tiene, la que llegó. Una operadora fija la atiende su receptor.
      const entries = mexicanForms(from).flatMap((form) =>
        [
          ...operatorDirectory(
            options.businessId,
            options.phoneNumberId,
            [form],
            canonical,
          ).keys(),
        ].map((id) => ({ id, form })),
      );
      if (entries.length === 0 || entries.some((e) => fixed.has(e.id)))
        return [];
      const entry = entries.find((e) => options.known?.(e.id)) ?? entries[0];
      if (!entry) return [];
      return [
        {
          operatorId: entry.id,
          phone: entry.form,
          receiver: createKapsoReceiver({
            ...options,
            recipient: entry.form,
            acceptMedia: true,
          }),
        },
      ];
    } catch {
      return [];
    }
  };
  return (raw, headers, now) => {
    if (!Number.isFinite(now.getTime())) return null;
    const candidates: {
      operatorId: string;
      phone?: string;
      receiver: (typeof receivers)[number]["receiver"];
    }[] = [...receivers, ...sender(raw)];
    for (const { operatorId, phone, receiver } of candidates) {
      const who = phone ? { phone } : {};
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
          ...who,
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
      // Botón de una confirmación de Google concreta: la respuesta va atada a
      // ese mensaje, no a la última pendiente (ADR 0020).
      const bound =
        payload.message.type === "interactive"
          ? GOOGLE_PROMPT_BUTTON.exec(result.reply.answer)
          : null;
      if (bound)
        return {
          operatorId,
          ...who,
          messageKey: result.reply.messageKey,
          ...waId(payload),
          sentAt: result.reply.sentAt,
          command: "operacion",
          operation: {
            kind: "googleAnswer",
            accept: bound[1] === "si",
            prompt: bound[2] ?? "",
          },
        };
      // Un botón vale exactamente lo mismo que escribir su texto: «Sí» o «No»
      // del plan, o «Sí vincular» / «No vincular» de Google (ADR 0020).
      const answer =
        payload.message.type === "text"
          ? result.reply.answer
          : payload.message.type === "interactive" &&
              Object.hasOwn(BUTTONS, result.reply.answer)
            ? BUTTONS[result.reply.answer as keyof typeof BUTTONS]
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
        ...who,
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
