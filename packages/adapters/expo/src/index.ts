import type { PushMessage, PushSender, PushTicket } from "@encorto/application";

// Expo Push API (DECISIONS.md, D5). Lotes de 100 mensajes por petición y
// 1000 ids por consulta de recibos. Con EXPO_ACCESS_TOKEN (push con seguridad
// mejorada) va como bearer. Nunca reintenta un POST ni expone la respuesta.

export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
export const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
const SEND_BATCH = 100;
const RECEIPT_BATCH = 1000;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1_000_000;

type Fetch = typeof fetch;

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;

const notRegistered = (entry: Record<string, unknown>) =>
  obj(entry.details)?.error === "DeviceNotRegistered";

export function createExpoPushSender(
  options: {
    accessToken?: string;
    fetch?: Fetch;
    sendUrl?: string;
    receiptsUrl?: string;
  } = {},
): PushSender {
  const accessToken = options.accessToken?.trim();
  if (accessToken !== undefined && !/^[\x21-\x7e]{10,512}$/.test(accessToken))
    throw new Error("Invalid Expo push configuration");
  const doFetch = options.fetch ?? fetch;
  const sendUrl = options.sendUrl ?? EXPO_PUSH_URL;
  const receiptsUrl = options.receiptsUrl ?? EXPO_RECEIPTS_URL;

  const post = async (url: string, body: unknown): Promise<unknown> => {
    const response = await doFetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok || text.length > MAX_RESPONSE_BYTES)
      throw new Error("Expo push request failed");
    return JSON.parse(text);
  };

  const sendBatch = async (batch: PushMessage[]): Promise<PushTicket[]> => {
    let data: unknown;
    try {
      data = obj(
        await post(
          sendUrl,
          batch.map((m) => ({
            to: m.to,
            title: m.title,
            body: m.body,
            sound: "default",
            priority: "high",
            ...(m.data ? { data: m.data } : {}),
          })),
        ),
      )?.data;
    } catch {
      return batch.map((m) => ({ to: m.to, status: "error" as const }));
    }
    // Expo responde un ticket por mensaje, en el mismo orden.
    const tickets = Array.isArray(data) ? data : [];
    return batch.map((m, i): PushTicket => {
      const ticket = obj(tickets[i]);
      if (ticket?.status === "ok" && typeof ticket.id === "string")
        return { to: m.to, status: "ok", ticketId: ticket.id };
      if (ticket?.status === "error" && notRegistered(ticket))
        return { to: m.to, status: "invalid_token" };
      return { to: m.to, status: "error" };
    });
  };

  return {
    async send(messages) {
      const out: PushTicket[] = [];
      for (let i = 0; i < messages.length; i += SEND_BATCH)
        out.push(...(await sendBatch(messages.slice(i, i + SEND_BATCH))));
      return out;
    },
    async receipts(ticketIds) {
      const out: {
        ticketId: string;
        status: "ok" | "invalid_token" | "error";
      }[] = [];
      for (let i = 0; i < ticketIds.length; i += RECEIPT_BATCH) {
        const ids = ticketIds.slice(i, i + RECEIPT_BATCH);
        let data: Record<string, unknown> | null;
        try {
          data = obj(obj(await post(receiptsUrl, { ids }))?.data);
        } catch {
          continue;
        }
        for (const id of ids) {
          const receipt = obj(data?.[id]);
          // Sin recibo todavía: queda pendiente para la siguiente consulta.
          if (!receipt) continue;
          out.push({
            ticketId: id,
            status:
              receipt.status === "ok"
                ? "ok"
                : notRegistered(receipt)
                  ? "invalid_token"
                  : "error",
          });
        }
      }
      return out;
    },
  };
}
