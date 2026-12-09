import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createKapsoReceiver, kapsoChatScope } from "./index.js";

const config = {
  secret: "synthetic-signing-secret",
  phoneNumberId: "100000000",
  recipient: "15555550100",
  mode: "preview" as const,
};
const fixture = () => ({
  phone_number_id: config.phoneNumberId,
  message: {
    id: "wamid.synthetic-only",
    timestamp: "1730092800",
    type: "text",
    text: { body: "Sí, pagué 💸" },
    from: config.recipient,
    kapso: { direction: "inbound", origin: "cloud_api" },
  },
  conversation: {
    phone_number: config.recipient,
    phone_number_id: config.phoneNumberId,
  },
});
type Headers = Record<string, string | string[] | undefined>;
function signed(
  raw: Buffer,
  overrides: Headers = {},
  secret = config.secret,
): Headers {
  return {
    "X-Webhook-Signature": createHmac("sha256", secret)
      .update(raw)
      .digest("hex"),
    "X-Webhook-Event": "whatsapp.message.received",
    "X-Webhook-Payload-Version": "v2",
    "X-Idempotency-Key": "opaque delivery:synthetic/non-uuid",
    ...overrides,
  };
}
function decode(payload: unknown, headers: Headers = {}) {
  const raw = Buffer.from(JSON.stringify(payload));
  return createKapsoReceiver(config).decode(raw, signed(raw, headers));
}

describe("Kapso receiver (synthetic fixtures only)", () => {
  it("shares the original scope without requiring a signing secret", () => {
    const scope = kapsoChatScope(
      config.phoneNumberId,
      `+${config.recipient}`,
      config.mode,
    );
    expect(scope).toBe(createKapsoReceiver(config).scope);
    expect(scope).toBe(
      createKapsoReceiver({ ...config, secret: "rotated-secret" }).scope,
    );
    expect(
      kapsoChatScope(config.phoneNumberId, config.recipient, "live"),
    ).not.toBe(scope);
    expect(() =>
      kapsoChatScope(config.phoneNumberId, "invalid", config.mode),
    ).toThrow();
  });

  it("returns only the transient answer, ISO timestamp and scoped hashes", () => {
    const receiver = createKapsoReceiver(config);
    const result = decode(fixture());
    expect(result).toEqual({
      kind: "reply",
      reply: {
        scope: receiver.scope,
        deliveryKey: expect.stringMatching(/^[a-f0-9]{64}$/),
        messageKey: expect.stringMatching(/^[a-f0-9]{64}$/),
        answer: "Sí, pagué 💸",
        sentAt: "2024-10-28T05:20:00.000Z",
      },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(config.recipient);
    expect(serialized).not.toContain("wamid.");
    expect(serialized).not.toContain(config.phoneNumberId);
  });

  it("authenticates the exact bytes, including whitespace, unicode and escapes", () => {
    const raw = Buffer.from(
      JSON.stringify(fixture(), null, 2).replace("Sí", "S\\u00ed"),
    );
    const receiver = createKapsoReceiver(config);
    expect(receiver.decode(raw, signed(raw)).kind).toBe("reply");
    const reserialized = Buffer.from(
      JSON.stringify(JSON.parse(raw.toString())),
    );
    expect(receiver.decode(reserialized, signed(raw))).toEqual({
      kind: "invalid",
      status: 401,
    });
    expect(
      receiver.decode(Buffer.concat([raw, Buffer.from(" ")]), signed(raw)),
    ).toEqual({ kind: "invalid", status: 401 });
  });

  it.each([
    undefined,
    [],
    ["a", "b"],
    "",
    "ab",
    "g".repeat(64),
    `sha256=${"a".repeat(64)}`,
    "a".repeat(64),
  ])(
    "rejects malformed or forged signatures before malformed JSON or ignored events: %j",
    (signature) => {
      const raw = Buffer.from("not json");
      for (const event of [
        "whatsapp.message.received",
        "whatsapp.message.sent",
      ]) {
        expect(
          createKapsoReceiver(config).decode(
            raw,
            signed(raw, {
              "X-Webhook-Signature": signature,
              "X-Webhook-Event": event,
            }),
          ),
        ).toEqual({ kind: "invalid", status: 401 });
      }
    },
  );

  it("accepts header casing and hex casing, but rejects duplicate signatures", () => {
    const raw = Buffer.from(JSON.stringify(fixture()));
    const headers = Object.fromEntries(
      Object.entries(signed(raw)).map(([key, value]) => [
        key.toLowerCase(),
        value,
      ]),
    );
    headers["x-webhook-signature"] = String(
      headers["x-webhook-signature"],
    ).toUpperCase();
    expect(createKapsoReceiver(config).decode(raw, headers).kind).toBe("reply");
    headers["X-Webhook-Signature"] = headers["x-webhook-signature"];
    expect(createKapsoReceiver(config).decode(raw, headers)).toEqual({
      kind: "invalid",
      status: 401,
    });
  });

  it("ignores signed irrelevant events without requiring an incoming payload", () => {
    const raw = Buffer.from("not incoming JSON");
    expect(
      createKapsoReceiver(config).decode(
        raw,
        signed(raw, { "X-Webhook-Event": "whatsapp.thread.standby" }),
      ),
    ).toEqual({ kind: "ignored" });
  });

  it.each(["{", "null", "[]", "42", '"text"', "{}"])(
    "rejects malformed incoming payload %s",
    (body) => {
      const raw = Buffer.from(body);
      expect(createKapsoReceiver(config).decode(raw, signed(raw))).toEqual({
        kind: "invalid",
        status: 400,
      });
    },
  );

  it("rejects signed invalid UTF-8", () => {
    const raw = Buffer.concat([
      Buffer.from('{"text":"'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    expect(createKapsoReceiver(config).decode(raw, signed(raw))).toEqual({
      kind: "invalid",
      status: 400,
    });
  });

  it.each([undefined, "v1", "v3", ["v2"]])(
    "rejects unsupported/missing version %j",
    (version) => {
      expect(
        decode(fixture(), { "X-Webhook-Payload-Version": version }),
      ).toEqual({ kind: "invalid", status: 400 });
    },
  );

  it.each([
    { batch: true, data: [fixture()] },
    { ...fixture(), batch: true },
    { ...fixture(), data: [fixture()] },
    [fixture(), fixture()],
  ])("rejects batches without processing any item", (payload) => {
    expect(decode(payload)).toEqual({ kind: "invalid", status: 400 });
  });

  it("rejects the provider batch header", () => {
    expect(decode(fixture(), { "X-Webhook-Batch": "true" })).toEqual({
      kind: "invalid",
      status: 400,
    });
  });

  it.each([
    { phone_number_id: "200000000" },
    { conversation: { phone_number: "15555550200" } },
    {
      conversation: {
        phone_number: config.recipient,
        phone_number_id: "200000000",
      },
    },
    { message: { ...fixture().message, from: "15555550200" } },
    { message: { ...fixture().message, from: "+1 5555550100" } },
    { message: { ...fixture().message, from: "US.synthetic" } },
    { message: { ...fixture().message, from: null } },
  ])("ignores another account, chat or conflicting identity %j", (patch) => {
    expect(decode({ ...fixture(), ...patch })).toEqual({ kind: "ignored" });
  });

  it("does not resolve a BSUID-only identity into a phone", () => {
    const { from: _from, ...message } = fixture().message;
    expect(
      decode({
        ...fixture(),
        message: { ...message, from_user_id: "US.synthetic" },
        conversation: { business_scoped_user_id: "US.synthetic" },
      }),
    ).toEqual({ kind: "ignored" });
  });

  it.each([
    { direction: "outbound" },
    { direction: "inbound", passive: true },
    { direction: "inbound", origin: "history_sync" },
    { direction: "inbound", origin: "other_app" },
    {},
  ])("ignores non-actionable message direction/origin %j", (kapso) => {
    expect(
      decode({ ...fixture(), message: { ...fixture().message, kapso } }),
    ).toEqual({ kind: "ignored" });
  });

  it("ignores passive conversation threads", () => {
    expect(
      decode({
        ...fixture(),
        conversation: {
          ...fixture().conversation,
          kapso: { thread: { passive: true } },
        },
      }),
    ).toEqual({ kind: "ignored" });
  });

  it.each(["image", "audio", "reaction", "button", "template"])(
    "ignores unsupported %s, including unconfirmed template button payloads",
    (type) => {
      expect(
        decode({
          ...fixture(),
          message: {
            ...fixture().message,
            type,
            button: { payload: "paid", text: "paid" },
          },
        }),
      ).toEqual({ kind: "ignored" });
    },
  );

  it("uses interactive button id, never its title or text fallback", () => {
    const message = {
      ...fixture().message,
      type: "interactive",
      interactive: {
        type: "button_reply",
        button_reply: { id: "not_paid", title: "Sí, pagué" },
      },
    };
    expect(decode({ ...fixture(), message })).toMatchObject({
      kind: "reply",
      reply: { answer: "not_paid" },
    });
    message.interactive.button_reply.id = "";
    expect(decode({ ...fixture(), message })).toEqual({
      kind: "invalid",
      status: 400,
    });
    message.interactive.type = "list_reply";
    expect(decode({ ...fixture(), message })).toEqual({ kind: "ignored" });
  });

  it.each([
    undefined,
    null,
    1730092800,
    "",
    "NaN",
    "-1",
    "0",
    "1.2",
    "1e9",
    "253402300800",
    "99999999999999999",
  ])("requires a valid epoch string %j", (timestamp) => {
    expect(
      decode({ ...fixture(), message: { ...fixture().message, timestamp } }),
    ).toEqual({ kind: "invalid", status: 400 });
  });

  it.each([undefined, "", "   ", 42])("requires a message id %j", (id) => {
    expect(
      decode({ ...fixture(), message: { ...fixture().message, id } }),
    ).toEqual({ kind: "invalid", status: 400 });
  });

  it.each([undefined, "", "   ", ["opaque"]])(
    "requires an unambiguous delivery key %j",
    (key) => {
      expect(decode(fixture(), { "X-Idempotency-Key": key })).toEqual({
        kind: "invalid",
        status: 400,
      });
    },
  );

  it("normalizes only an initial plus, snapshots config, and survives secret rotation", () => {
    const options = { ...config, recipient: `+${config.recipient}` };
    const receiver = createKapsoReceiver(options);
    options.recipient = "15555550200";
    const payload = fixture();
    payload.message.from = `+${config.recipient}`;
    const raw = Buffer.from(JSON.stringify(payload));
    const original = receiver.decode(raw, signed(raw));
    expect(original).toEqual(decode(fixture()));
    const rotated = createKapsoReceiver({
      ...config,
      secret: "rotated-synthetic",
    });
    expect(rotated.decode(raw, signed(raw, {}, "rotated-synthetic"))).toEqual(
      original,
    );
    expect(rotated.decode(raw, signed(raw))).toEqual({
      kind: "invalid",
      status: 401,
    });
  });

  it("separates scopes by account/chat/mode and hashes delivery and message independently", () => {
    const scopes = [
      config,
      { ...config, phoneNumberId: "200000000" },
      { ...config, recipient: "15555550200" },
      { ...config, mode: "live" as const },
    ].map((options) => createKapsoReceiver(options).scope);
    expect(new Set(scopes).size).toBe(4);
    const first = decode(fixture());
    const retry = decode(fixture(), { "X-Idempotency-Key": "second-delivery" });
    const otherMessage = decode({
      ...fixture(),
      message: { ...fixture().message, id: "wamid.other-synthetic" },
    });
    if (
      first.kind !== "reply" ||
      retry.kind !== "reply" ||
      otherMessage.kind !== "reply"
    )
      throw new Error("Expected synthetic replies");
    expect(first.reply.deliveryKey).not.toBe(retry.reply.deliveryKey);
    expect(first.reply.messageKey).toBe(retry.reply.messageKey);
    expect(first.reply.messageKey).not.toBe(otherMessage.reply.messageKey);
    expect(first.reply.deliveryKey).toBe(otherMessage.reply.deliveryKey);
    expect(first.reply.deliveryKey).not.toBe(first.reply.messageKey);
  });

  it.each([
    { secret: "" },
    { phoneNumberId: "../account" },
    { recipient: "15555550100,15555550200" },
    { recipient: " 15555550100" },
  ])("rejects invalid configuration without disclosing it %j", (patch) => {
    expect(() => createKapsoReceiver({ ...config, ...patch })).toThrow(
      "Invalid Kapso receiver configuration",
    );
  });
});
