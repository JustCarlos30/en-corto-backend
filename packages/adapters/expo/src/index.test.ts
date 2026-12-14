import { describe, expect, it, vi } from "vitest";
import {
  createExpoPushSender,
  EXPO_PUSH_URL,
  EXPO_RECEIPTS_URL,
} from "./index.js";

const token = (n: number) => `ExponentPushToken[device-token-${n}]`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe("Expo Push API", () => {
  it("manda en lotes de 100 con bearer y mapea los tickets", async () => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const batch = JSON.parse(String(init?.body)) as { to: string }[];
        return json({
          data: batch.map((m, i) =>
            m.to === token(1)
              ? {
                  status: "error",
                  message: "not registered",
                  details: { error: "DeviceNotRegistered" },
                }
              : i === 2
                ? { status: "error", details: { error: "MessageRateExceeded" } }
                : { status: "ok", id: `tk-${m.to}` },
          ),
        });
      },
    );
    const sender = createExpoPushSender({
      accessToken: "expo-access-token-123",
      fetch: fetch as typeof globalThis.fetch,
    });
    const messages = Array.from({ length: 101 }, (_, i) => ({
      to: token(i),
      title: "¡Ya cayó!",
      body: "Ana · $650.00 MXN verificado.",
      data: { chargeId: "c" },
    }));
    const tickets = await sender.send(messages);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(EXPO_PUSH_URL);
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer expo-access-token-123",
    );
    expect(JSON.parse(String(init?.body))).toHaveLength(100);
    expect(tickets[0]).toEqual({
      to: token(0),
      status: "ok",
      ticketId: `tk-${token(0)}`,
    });
    expect(tickets[1]).toEqual({ to: token(1), status: "invalid_token" });
    expect(tickets[2]).toEqual({ to: token(2), status: "error" });
    expect(tickets).toHaveLength(101);
  });

  it("una falla de red o HTTP marca el lote como error, sin lanzar", async () => {
    const sender = createExpoPushSender({
      fetch: (async () => json({ errors: [] }, 500)) as typeof fetch,
    });
    expect(
      await sender.send([{ to: token(1), title: "t", body: "b" }]),
    ).toEqual([{ to: token(1), status: "error" }]);
  });

  it("recibos: DeviceNotRegistered → invalid_token; sin recibo, pendiente", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request) =>
      json({
        data: {
          a: { status: "ok" },
          b: { status: "error", details: { error: "DeviceNotRegistered" } },
        },
      }),
    );
    const sender = createExpoPushSender({
      fetch: fetch as typeof globalThis.fetch,
    });
    expect(await sender.receipts?.(["a", "b", "c"])).toEqual([
      { ticketId: "a", status: "ok" },
      { ticketId: "b", status: "invalid_token" },
    ]);
    expect(fetch.mock.calls[0]?.[0]).toBe(EXPO_RECEIPTS_URL);
  });

  it("rechaza un token de acceso inválido", () => {
    expect(() =>
      createExpoPushSender({ accessToken: "con espacios y más" }),
    ).toThrow();
  });
});
