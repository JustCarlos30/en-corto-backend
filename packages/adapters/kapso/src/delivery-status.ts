import { type Headers, header, object, strictJson } from "./http.js";
import { validKapsoSignature } from "./signature.js";

// Estados de entrega de lo que mandó nuestro número (webhook de Kapso v2):
// `whatsapp.message.failed` (Meta lo rechazó después de aceptarlo, p. ej.
// 131053 «Media upload error») y `whatsapp.message.not_sent`. Solo se leen
// para dejar una línea de diagnóstico: código, título y los últimos 4 dígitos.
// Nunca es un mensaje entrante. Forma según https://docs.kapso.ai (Event
// types); se lee a la defensiva: cualquier campo puede faltar.

export type DeliveryFailure = {
  event: "failed" | "not_sent";
  code?: number;
  title?: string;
  /** Últimos 4 dígitos del destinatario, si venía. */
  last4?: string;
};

const EVENTS: Readonly<Record<string, DeliveryFailure["event"]>> = {
  "whatsapp.message.failed": "failed",
  "whatsapp.message.not_sent": "not_sent",
};

const code = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

// Título de Meta (p. ej. «Media upload error»): sin forma libre ni saltos.
const title = (value: unknown) =>
  typeof value === "string" && value.trim()
    ? value.replace(/[^\w .,:'()-]/g, "").slice(0, 80) || undefined
    : undefined;

export function createDeliveryFailureDecoder(options: {
  secret: string;
  phoneNumberId: string;
}) {
  return (raw: Buffer, headers: Headers): DeliveryFailure | null => {
    const event = EVENTS[header(headers, "x-webhook-event") ?? ""];
    if (!event || !validKapsoSignature(raw, headers, options.secret))
      return null;
    try {
      const payload = object(strictJson(raw));
      // Nunca el de otro número (si lo trae, debe ser el nuestro).
      if (
        payload.phone_number_id !== undefined &&
        payload.phone_number_id !== options.phoneNumberId
      )
        return null;
      const message = object(payload.message);
      const kapso = object(message.kapso);
      if (kapso.direction !== undefined && kapso.direction !== "outbound")
        return null;
      // failed: el último estado con errores; not_sent: `message.error`.
      const statuses = Array.isArray(kapso.statuses) ? kapso.statuses : [];
      const withError = [...statuses]
        .reverse()
        .map((s) => object(s))
        .find((s) => Array.isArray(s.errors) && s.errors.length > 0);
      const error = withError
        ? object((withError.errors as unknown[])[0])
        : Array.isArray(message.errors)
          ? object(message.errors[0])
          : object(message.error);
      const to = typeof message.to === "string" ? message.to : "";
      const failure: DeliveryFailure = { event };
      const c = code(error.code);
      const t = title(error.title) ?? title(message.reason);
      if (c !== undefined) failure.code = c;
      if (t) failure.title = t;
      if (/^\+?\d{7,15}$/.test(to)) failure.last4 = to.slice(-4);
      return failure;
    } catch {
      return { event };
    }
  };
}

/** Línea de log sin datos personales (solo los últimos 4 dígitos). */
export function deliveryFailureLine(f: DeliveryFailure): string {
  return [
    `WhatsApp delivery ${f.event}:`,
    `code=${f.code ?? "unknown"}`,
    `title="${f.title ?? "unknown"}"`,
    `to=***${f.last4 ?? "????"}`,
  ].join(" ");
}
