import { createHash, createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createOperatorDecoder, createPatientOptOutDecoder } from "./index.js";
import { createMediaDownloader } from "./media.js";
const now = new Date("2026-12-08T12:00:00Z");
const options = {
  businessId: "test",
  phoneNumberId: "1234",
  phones: ["525512345678"],
  secret: "test-secret",
  mode: "preview" as const,
};
function message(type = "audio", extra = {}) {
  const raw = Buffer.from(
    JSON.stringify({
      phone_number_id: "1234",
      message: {
        id: "wamid.test",
        from: options.phones[0],
        timestamp: String(now.getTime() / 1000),
        type,
        audio: { id: "media_1" },
        text: { body: "BAJA" },
        kapso: { direction: "inbound" },
        ...extra,
      },
      conversation: { phone_number: options.phones[0] },
    }),
  );
  return {
    raw,
    headers: {
      "x-webhook-signature": createHmac("sha256", options.secret)
        .update(raw)
        .digest("hex"),
      "x-webhook-event": "whatsapp.message.received",
      "x-webhook-payload-version": "v2",
      "x-idempotency-key": "delivery",
    },
  };
}
it("media inherits signature, sender, channel and freshness checks", () => {
  const decode = createOperatorDecoder(options);
  const item = message();
  expect(decode(item.raw, item.headers, now)).toMatchObject({
    command: "operacion",
    operation: { kind: "media", mediaType: "audio", mediaId: "media_1" },
  });
  expect(decode(item.raw, {}, now)).toBeNull();
  expect(
    decode(item.raw, item.headers, new Date(now.getTime() + 301000)),
  ).toBeNull();
  for (const extra of [
    { from: "525500000000" },
    { kapso: { direction: "outbound" } },
    { kapso: { direction: "inbound", passive: true } },
    { audio: { id: "https://evil.test" } },
  ]) {
    const wrong = message("audio", extra);
    expect(decode(wrong.raw, wrong.headers, now)).toBeNull();
  }
});
it("audio carries Kapso's bounded transcript only when present", () => {
  const decode = createOperatorDecoder(options);
  const spoken = message("audio", {
    kapso: { direction: "inbound", transcript: { text: " Ana, 500 " } },
  });
  expect(decode(spoken.raw, spoken.headers, now)).toMatchObject({
    operation: { kind: "media", mediaType: "audio", transcript: "Ana, 500" },
  });
  for (const transcript of [{ text: "  " }, { text: 42 }, "Ana"]) {
    const item = message("audio", {
      kapso: { direction: "inbound", transcript },
    });
    expect(decode(item.raw, item.headers, now)?.operation).not.toHaveProperty(
      "transcript",
    );
  }
});
it("BAJA requires an authenticated direct patient text", () => {
  const decode = createPatientOptOutDecoder(options);
  const item = message("text");
  expect(decode(item.raw, item.headers, now)).toBe("5512345678");
  expect(decode(item.raw, {}, now)).toBeNull();
  const wrong = message("text", { text: { body: "no BAJA" } });
  expect(decode(wrong.raw, wrong.headers, now)).toBeNull();
});
it("downloads only allowlisted HTTPS media without leaking credentials to CDN", async () => {
  const data = Buffer.from("image");
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        url: "https://lookaside.fbsbx.com/media",
        mime_type: "image/png",
        sha256: createHash("sha256").update(data).digest("hex"),
      }),
    )
    .mockResolvedValueOnce(new Response(data));
  const download = createMediaDownloader({
    apiKey: "private-key",
    phoneNumberId: "1234",
    hosts: ["lookaside.fbsbx.com"],
    transport,
  });
  expect((await download("media_1", "image")).data).toEqual(data);
  expect(transport.mock.calls[1]?.[1]?.headers).toEqual({});
  expect(transport.mock.calls[1]?.[1]?.redirect).toBe("error");
  transport.mockResolvedValueOnce(
    Response.json({ url: "https://evil.test/media", mime_type: "image/png" }),
  );
  await expect(download("media_1", "image")).rejects.toThrow();
  expect(transport).toHaveBeenCalledTimes(3);
});
it("rejects altered bytes and oversized documents", async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        url: "https://api.kapso.ai/media",
        mime_type: "text/xml",
        sha256: "wrong",
      }),
    )
    .mockResolvedValueOnce(new Response("<xml/>"));
  const download = createMediaDownloader({
    apiKey: "key",
    phoneNumberId: "1234",
    hosts: [],
    transport,
  });
  await expect(download("media_1", "document")).rejects.toThrow("checksum");
  transport
    .mockResolvedValueOnce(
      Response.json({
        url: "https://api.kapso.ai/media",
        mime_type: "text/xml",
        sha256: "wrong",
      }),
    )
    .mockResolvedValueOnce(new Response("x".repeat(1000001)));
  await expect(download("media_1", "document")).rejects.toThrow("large");
});
