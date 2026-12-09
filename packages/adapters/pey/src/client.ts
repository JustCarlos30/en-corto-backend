import type { PaymentGateway } from "@yacayo/application";
import { readJson } from "./http.js";
import { toTransaction } from "./mapping.js";
import { idPattern } from "./shared.js";

/** Gateway HTTP de PEY: cobros CoDi push y consulta de transacciones. */
export function createPeyGateway(options: {
  apiKey: string;
  /** Sin ID, pey usa la cuenta CoDi ligada a la API key. */
  bankAccountId?: string;
  transport?: typeof fetch;
}): PaymentGateway {
  if (
    !options.apiKey.trim() ||
    (options.bankAccountId !== undefined &&
      !idPattern.test(options.bankAccountId))
  )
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
          ...(options.bankAccountId
            ? { bankAccountId: options.bankAccountId }
            : {}),
          numRef: String(
            Number.parseInt(charge.id.slice(0, 8), 16) % 10_000_000,
          ),
          metadata: { chargeId: charge.id },
        });
        if ([400, 401, 403, 429].includes(response.status))
          return { status: "rejected" };
        if (response.status !== 200) return { status: "unknown" };
        const data = await readJson(response);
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
        return toTransaction(id, await readJson(response));
      } catch {
        return null;
      }
    },
  };
}
