import { afterEach, describe, expect, it, vi } from "vitest";
import { createKapsoTemplateSender } from "./index.js";

const options = () => ({
  apiKey: "fake-test-key",
  phoneNumberId: "123456789",
  recipient: "15555550100",
  language: "es_MX",
  names: { recordatorio: "aviso_exacto", confirmacion: "pago_exacto" },
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Kapso sender (fake transport only)", () => {
  it.each(["recordatorio", "confirmacion"] as const)(
    "sends exact %s configuration once to the fixed recipient",
    async (template) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ messages: [{ id: "wamid.fake" }] })),
        );
      vi.stubGlobal("fetch", fetchMock);
      const config = options();
      const expectedName = config.names[template];
      const sender = createKapsoTemplateSender(config);
      config.recipient = "15555550200";
      config.names[template] = "mutated";
      expect(await sender.send(template)).toEqual({
        status: "accepted",
        providerMessageId: "wamid.fake",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      expect(url).toBe(
        "https://api.kapso.ai/meta/whatsapp/v24.0/123456789/messages",
      );
      expect(init).toMatchObject({
        method: "POST",
        redirect: "error",
        headers: {
          "X-API-Key": "fake-test-key",
          "Content-Type": "application/json",
        },
      });
      expect(JSON.parse(init.body)).toEqual({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: "15555550100",
        type: "template",
        template: { name: expectedName, language: { code: "es_MX" } },
      });
    },
  );

  it.each([400, 401, 402, 403, 409, 422, 429])(
    "classifies HTTP %s as rejection without retry",
    async (status) => {
      const transport = vi
        .fn()
        .mockResolvedValue(new Response("secret", { status }));
      vi.stubGlobal("fetch", transport);
      expect(
        await createKapsoTemplateSender(options()).send("recordatorio"),
      ).toEqual({ status: "failed" });
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it.each([408, 500, 502, 503])("keeps HTTP %s ambiguous", async (status) => {
    const transport = vi.fn().mockResolvedValue(new Response("", { status }));
    vi.stubGlobal("fetch", transport);
    expect(
      await createKapsoTemplateSender(options()).send("confirmacion"),
    ).toEqual({ status: "unknown" });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    {},
    { messages: [] },
    { messages: [{ id: "" }] },
    { messages: [{ id: 42 }] },
    { messages: [null, { id: "later" }] },
  ])("requires messages[0].id in success response %j", async (body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify(body))),
    );
    expect(
      await createKapsoTemplateSender(options()).send("confirmacion"),
    ).toEqual({ status: "unknown" });
  });

  it("does not retry or expose network/redirect errors", async () => {
    const transport = vi
      .fn()
      .mockRejectedValue(new Error("sensitive provider error"));
    vi.stubGlobal("fetch", transport);
    expect(
      await createKapsoTemplateSender(options()).send("recordatorio"),
    ).toEqual({ status: "unknown" });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("aborts once after ten seconds and returns unknown", async () => {
    vi.useFakeTimers();
    const transport = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    );
    vi.stubGlobal("fetch", transport);
    const result = createKapsoTemplateSender(options()).send("recordatorio");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toEqual({ status: "unknown" });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects path injection and multiple recipients before any request", () => {
    const transport = vi.fn();
    vi.stubGlobal("fetch", transport);
    expect(() =>
      createKapsoTemplateSender({ ...options(), phoneNumberId: "../other" }),
    ).toThrow("Invalid Kapso template configuration");
    expect(() =>
      createKapsoTemplateSender({
        ...options(),
        recipient: "15555550100,15555550200",
      }),
    ).toThrow("Invalid Kapso template configuration");
    expect(transport).not.toHaveBeenCalled();
  });
});
