import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  type Charge,
  type PaymentEvent,
  type PaymentGateway,
  type PaymentTransaction,
  moneyMinor,
} from "@yacayo/application";

const idPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const correlation = (metadata: unknown) => {
  const value = obj(obj(metadata).externalMetadata).chargeId;
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value)
    ? value
    : undefined;
};
async function json(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) throw new Error("Invalid provider response");
  let length = 0;
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > 65536) throw new Error("Invalid provider response");
      chunks.push(chunk.value);
    }
    return obj(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      ),
    );
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createPeyGateway(options: {
  apiKey: string;
  bankAccountId: string;
  transport?: typeof fetch;
}): PaymentGateway {
  if (!options.apiKey.trim() || !idPattern.test(options.bankAccountId))
    throw new Error("Invalid PEY configuration");
  const transport = options.transport ?? fetch;
  const request = (path: string, body?: unknown) =>
    transport(`https://api.pey.mx${path}`, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return {
    async create(charge) {
      if (
        charge.status !== "sending" ||
        !charge.approvedAt ||
        !/^\d{10}$/.test(charge.patient.phone) ||
        !Number.isSafeInteger(charge.amountMinor) ||
        charge.amountMinor < 1 ||
        charge.amountMinor > 100_000_000
      )
        return { status: "rejected" };
      try {
        const response = await request("/codi/pn", {
          amount: charge.amountMinor / 100,
          phoneNumber: charge.patient.phone,
          concept: charge.concept,
          expiration: 600,
          bankAccountId: options.bankAccountId,
          numRef: String(
            Number.parseInt(charge.id.slice(0, 8), 16) % 10_000_000,
          ),
          metadata: { chargeId: charge.id },
        });
        if ([400, 401, 403, 429].includes(response.status))
          return { status: "rejected" };
        if (response.status !== 200) return { status: "unknown" };
        const data = await json(response);
        return typeof data.transactionId === "string" &&
          idPattern.test(data.transactionId) &&
          typeof data.codiId === "string" &&
          /^\d{20}$/.test(data.codiId)
          ? {
              status: "accepted",
              transactionId: data.transactionId,
              codiId: data.codiId,
            }
          : { status: "unknown" };
      } catch {
        return { status: "unknown" };
      }
    },
    async get(id) {
      if (!idPattern.test(id)) return null;
      try {
        const response = await request(`/transaction/${id}`);
        if (!response.ok) return null;
        const data = await json(response);
        const amountMinor = moneyMinor(data.amount);
        if (
          data.id !== id ||
          !amountMinor ||
          !["PENDING", "PAID"].includes(String(data.status))
        )
          return null;
        const chargeId = correlation(data.metadata);
        const trackingKey = obj(data.metadata).trackingKey;
        return {
          id,
          amountMinor,
          status: data.status as "PENDING" | "PAID",
          currency: String(data.currency),
          payableType: String(data.payableType),
          paymentMethod: String(data.paymentMethod),
          ...(chargeId ? { chargeId } : {}),
          ...(typeof data.datePaid === "number"
            ? { datePaid: data.datePaid }
            : {}),
          ...(typeof trackingKey === "string" ? { trackingKey } : {}),
        };
      } catch {
        return null;
      }
    },
  };
}

type Headers = Record<string, string | string[] | undefined>;
function header(headers: Headers, name: string): string | undefined {
  const values = Object.entries(headers).filter(
    ([key]) => key.toLowerCase() === name,
  );
  return values.length === 1 && typeof values[0]?.[1] === "string"
    ? values[0][1]
    : undefined;
}

export function createPeyReceiver(options: {
  secret: string;
  apiKeyId: string;
  bankAccountId: string;
}) {
  const encoded = options.secret.replace(/^whsec_/, "");
  const key = Buffer.from(encoded, "base64");
  if (
    key.length < 16 ||
    key.toString("base64") !== encoded ||
    !idPattern.test(options.apiKeyId) ||
    !idPattern.test(options.bankAccountId)
  )
    throw new Error("Invalid PEY webhook configuration");
  return (
    raw: Buffer,
    headers: Headers,
    now: Date,
  ):
    | { kind: "invalid"; status: 400 | 401 }
    | { kind: "ignored" }
    | { kind: "event"; event: PaymentEvent } => {
    const id = header(headers, "webhook-id");
    const timestamp = header(headers, "webhook-timestamp");
    const signatures = header(headers, "webhook-signature");
    if (
      raw.length > 65536 ||
      !id ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
      !timestamp ||
      !/^\d{10}$/.test(timestamp) ||
      !Number.isFinite(now.getTime()) ||
      Math.abs(now.getTime() / 1000 - Number(timestamp)) > 300 ||
      !signatures ||
      signatures.length > 2048
    )
      return { kind: "invalid", status: 401 };
    const expected = createHmac("sha256", key)
      .update(`${id}.${timestamp}.`)
      .update(raw)
      .digest();
    const valid = signatures.split(/\s+/).some((part) => {
      if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(part)) return false;
      const actual = Buffer.from(part.slice(3), "base64");
      return (
        actual.length === expected.length && timingSafeEqual(actual, expected)
      );
    });
    if (!valid) return { kind: "invalid", status: 401 };
    let data: Record<string, unknown>;
    try {
      data = obj(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
      );
    } catch {
      return { kind: "invalid", status: 400 };
    }
    if (data.type !== "codi.pn.payment_received") return { kind: "ignored" };
    if (
      data.apiKeyId !== options.apiKeyId ||
      data.bankAccountId !== options.bankAccountId
    )
      return { kind: "invalid", status: 401 };
    const amountMinor = moneyMinor(data.amount);
    if (
      !amountMinor ||
      typeof data.transactionId !== "string" ||
      !idPattern.test(data.transactionId) ||
      !Number.isSafeInteger(data.datePaid) ||
      Number(data.datePaid) <= 0 ||
      Number(data.datePaid) > now.getTime() / 1000 + 60
    )
      return { kind: "invalid", status: 400 };
    const metadata = obj(data.metadata);
    const chargeId = correlation(data.metadata);
    const senderBankCode = String(metadata.bankCode ?? "");
    return {
      kind: "event",
      event: {
        id: createHash("sha256").update(id).digest("hex"),
        transactionId: data.transactionId,
        amountMinor,
        apiKeyId: options.apiKeyId,
        bankAccountId: options.bankAccountId,
        datePaid: Number(data.datePaid),
        ...(chargeId ? { chargeId } : {}),
        ...(typeof metadata.trackingKey === "string" &&
        /^[A-Za-z0-9]{1,30}$/.test(metadata.trackingKey)
          ? { trackingKey: metadata.trackingKey }
          : {}),
        ...(/^\d{5}$/.test(senderBankCode) ? { senderBankCode } : {}),
      },
    };
  };
}

/** Solo preview: la consulta simulada jamás acredita sin un webhook firmado de prueba. */
export function createPreviewPeyGateway(): PaymentGateway {
  const transactions = new Map<string, PaymentTransaction>();
  return {
    async create(charge: Charge) {
      const id = createHash("sha256")
        .update(charge.id)
        .digest("hex")
        .slice(0, 26)
        .toUpperCase();
      transactions.set(id, {
        id,
        chargeId: charge.id,
        amountMinor: charge.amountMinor,
        status: "PAID",
        currency: "MXN",
        paymentMethod: "CODI",
        payableType: "API_CODI_PN",
      });
      return {
        status: "accepted",
        transactionId: id,
        codiId: "00000000000000000000",
      };
    },
    async get(id) {
      return transactions.get(id) ?? null;
    },
  };
}
