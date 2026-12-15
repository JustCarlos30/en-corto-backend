import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { PaymentEvent } from "@encorto/application";
import { toPaymentEvent } from "./mapping.js";
import { idPattern, MAX_JSON_BYTES, obj, strictUtf8 } from "./shared.js";

// Webhooks de PEY con firma Standard Webhooks (HMAC-SHA256, v1).

type Headers = Record<string, string | string[] | undefined>;

type PeyDecodeResult =
  | { kind: "invalid"; status: 400 | 401 }
  | { kind: "ignored" }
  | { kind: "event"; event: PaymentEvent }
  /**
   * Firma válida, pero el pago entró a otra cuenta de pey (la CLABE propia de
   * un consultorio, BANK_ROUTING). Solo con `tenantAccounts`: quien llama debe
   * aceptarlo únicamente si `bankAccountId` es la cuenta activa guardada del
   * dueño del cobro; si no, 401 como cualquier cuenta ajena.
   */
  | { kind: "tenant"; event: PaymentEvent; bankAccountId: string };

/** Encabezados duplicados o en arreglo se tratan como ausentes. */
function header(headers: Headers, name: string): string | undefined {
  const values = Object.entries(headers).filter(
    ([key]) => key.toLowerCase() === name,
  );
  return values.length === 1 && typeof values[0]?.[1] === "string"
    ? values[0][1]
    : undefined;
}

/** Devuelve el webhook-id si la firma es válida y está en la ventana de 5 min. */
function verifiedDeliveryId(
  key: Buffer,
  raw: Buffer,
  headers: Headers,
  now: Date,
): string | undefined {
  const id = header(headers, "webhook-id");
  const timestamp = header(headers, "webhook-timestamp");
  const signatures = header(headers, "webhook-signature");
  if (
    raw.length > MAX_JSON_BYTES ||
    !id ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
    !timestamp ||
    !/^\d{10}$/.test(timestamp) ||
    !Number.isFinite(now.getTime()) ||
    Math.abs(now.getTime() / 1000 - Number(timestamp)) > 300 ||
    !signatures ||
    signatures.length > 2048
  )
    return undefined;
  const expected = createHmac("sha256", key)
    .update(`${id}.${timestamp}.`)
    .update(raw)
    .digest();
  // Comparación en tiempo constante contra cada firma v1 candidata.
  const valid = signatures.split(/\s+/).some((part) => {
    if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(part)) return false;
    const actual = Buffer.from(part.slice(3), "base64");
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  });
  return valid ? id : undefined;
}

export function createPeyReceiver(options: {
  secret: string;
  /** Si se configuran, el evento debe coincidir con ellos. */
  apiKeyId?: string;
  bankAccountId?: string;
  /**
   * Con `bankAccountId`: un evento firmado de otra cuenta con forma de ULID
   * sale como `tenant` en vez de 401, para que el api lo compare con la
   * cuenta registrada del consultorio dueño del cobro.
   */
  tenantAccounts?: boolean;
}) {
  const encoded = options.secret.replace(/^whsec_/, "");
  const key = Buffer.from(encoded, "base64");
  if (
    key.length < 16 ||
    key.toString("base64") !== encoded ||
    (options.apiKeyId !== undefined && !idPattern.test(options.apiKeyId)) ||
    (options.bankAccountId !== undefined &&
      !idPattern.test(options.bankAccountId))
  )
    throw new Error("Invalid PEY webhook configuration");
  return (raw: Buffer, headers: Headers, now: Date): PeyDecodeResult => {
    const id = verifiedDeliveryId(key, raw, headers, now);
    if (!id) return { kind: "invalid", status: 401 };
    let data: Record<string, unknown>;
    try {
      data = obj(JSON.parse(strictUtf8(raw)));
    } catch {
      return { kind: "invalid", status: 400 };
    }
    if (
      data.type !== "codi.pn.payment_received" &&
      data.type !== "codi.qr.payment_received"
    )
      return { kind: "ignored" };
    if (options.apiKeyId !== undefined && data.apiKeyId !== options.apiKeyId)
      return { kind: "invalid", status: 401 };
    const reported = data.bankAccountId;
    const other =
      options.bankAccountId !== undefined && reported !== options.bankAccountId;
    if (
      other &&
      !(
        options.tenantAccounts &&
        typeof reported === "string" &&
        idPattern.test(reported)
      )
    )
      return { kind: "invalid", status: 401 };
    const deliveryId = createHash("sha256").update(id).digest("hex");
    if (other) {
      // Se registra la cuenta que pey firmó, no la de la plataforma.
      const event = toPaymentEvent(
        deliveryId,
        data,
        {
          ...(options.apiKeyId !== undefined
            ? { apiKeyId: options.apiKeyId }
            : {}),
          bankAccountId: reported as string,
        },
        now,
      );
      return event
        ? { kind: "tenant", event, bankAccountId: reported as string }
        : { kind: "invalid", status: 400 };
    }
    const event = toPaymentEvent(deliveryId, data, options, now);
    return event ? { kind: "event", event } : { kind: "invalid", status: 400 };
  };
}
