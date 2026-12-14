import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLoginDecoder,
  createOperatorDecoder,
  operatorDirectory,
  sendKapsoGoogleLink,
  sendKapsoPlan,
  sendKapsoText,
  sendKapsoTyping,
} from "./index.js";

const options = {
  businessId: "business-synthetic",
  phoneNumberId: "100000000",
  phones: ["+15555550100"],
  secret: "synthetic-secret",
  mode: "preview" as const,
};
const now = new Date("2026-12-07T12:00:00Z");
const fixture = () => ({
  phone_number_id: options.phoneNumberId,
  message: {
    id: "synthetic-message",
    from: "15555550100",
    timestamp: String(now.getTime() / 1000),
    type: "text",
    text: { body: " Entrar " },
    kapso: { direction: "inbound", origin: "cloud_api" },
  },
});
function signed(raw: Buffer) {
  return {
    "x-webhook-signature": createHmac("sha256", options.secret)
      .update(raw)
      .digest("hex"),
    "x-webhook-event": "whatsapp.message.received",
    "x-webhook-payload-version": "v2",
    "x-idempotency-key": "synthetic-delivery",
  };
}
function decode(payload: unknown, at = now) {
  const raw = Buffer.from(JSON.stringify(payload));
  return createLoginDecoder(options)(raw, signed(raw), at);
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("business login decoder", () => {
  it.each([
    [" ENTRÁR ", "entrar"],
    ["AYUDA", "ayuda"],
    ["uso", "uso"],
    ["recordatorio", "recordatorio"],
    ["pedir recordatorio", "recordatorio"],
    ["Confirmación", "confirmacion"],
    ["PEDIR CONFIRMACIÓN", "confirmacion"],
    ["última respuesta", "ultima-respuesta"],
    ["ultima-respuesta", "ultima-respuesta"],
    ["salir", "salir"],
  ])("decodes exact operator command %j", (text, command) => {
    const payload = fixture();
    payload.message.text.body = text;
    const raw = Buffer.from(JSON.stringify(payload));
    expect(createOperatorDecoder(options)(raw, signed(raw), now)).toEqual({
      operatorId: [
        ...operatorDirectory(
          options.businessId,
          options.phoneNumberId,
          options.phones,
        ).keys(),
      ][0],
      messageKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      sentAt: now.toISOString(),
      command,
    });
  });

  it.each([
    "Confirmo",
    "Reprogramar",
    "quiero ayuda",
    "uso!",
    "pedir  recordatorio",
    "recordatorio 100",
    "confirmacion to=15555550200",
    "__proto__",
    "toString",
    "Paciente Carlos 4761509858",
    "Cobrar Ana 500",
  ])(
    "does not infer commands; free text goes to the assistant verbatim: %j",
    (text) => {
      const payload = fixture();
      payload.message.text.body = text;
      const raw = Buffer.from(JSON.stringify(payload));
      const message = createOperatorDecoder(options)(raw, signed(raw), now);
      // Nunca se vuelve un comando: solo conversación con el asistente (ADR 0016).
      expect(message?.command).toBe("operacion");
      expect(message?.operation).toEqual({
        kind: "proposal",
        text: text.trim(),
      });
      expect(createLoginDecoder(options)(raw, signed(raw), now)).toBeNull();
    },
  );

  it("operator decoding retains receiver authentication and text-only checks", () => {
    const decode = createOperatorDecoder(options);
    const payload = fixture();
    for (const message of [
      { ...payload.message, from: "15555550200" },
      { ...payload.message, kapso: { direction: "outbound" } },
      { ...payload.message, kapso: { direction: "inbound", passive: true } },
      {
        ...payload.message,
        kapso: { direction: "inbound", origin: "history_sync" },
      },
      {
        ...payload.message,
        type: "interactive",
        interactive: { type: "button_reply", button_reply: { id: "ayuda" } },
      },
    ]) {
      const raw = Buffer.from(JSON.stringify({ ...payload, message }));
      expect(decode(raw, signed(raw), now)).toBeNull();
    }
    const raw = Buffer.from(JSON.stringify(payload));
    expect(
      decode(
        raw,
        { ...signed(raw), "x-webhook-signature": "0".repeat(64) },
        now,
      ),
    ).toBeNull();
    expect(
      decode(raw, signed(raw), new Date(now.getTime() + 300001)),
    ).toBeNull();
  });

  it("normalizes allowlisted phones and separates business/channel identities", () => {
    const directory = operatorDirectory(
      options.businessId,
      options.phoneNumberId,
      options.phones,
    );
    expect([...directory.values()]).toEqual(["15555550100"]);
    expect(directory).toEqual(
      operatorDirectory(options.businessId, options.phoneNumberId, [
        "15555550100",
      ]),
    );
    const id = [...directory.keys()][0] ?? "";
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(
      operatorDirectory("other", options.phoneNumberId, options.phones).has(id),
    ).toBe(false);
    expect(
      operatorDirectory(options.businessId, "200000000", options.phones).has(
        id,
      ),
    ).toBe(false);
    expect(() =>
      operatorDirectory(
        options.businessId,
        options.phoneNumberId,
        Array(17).fill("15555550100"),
      ),
    ).toThrow();
  });

  it("accepts only explicit normalized text, returns hashes and snapshots authorization", () => {
    const payload = fixture();
    payload.message.text.body = " ＥＮＴＲＡＲ\n";
    const result = decode(payload);
    expect(result).toEqual({
      operatorId: [
        ...operatorDirectory(
          options.businessId,
          options.phoneNumberId,
          options.phones,
        ).keys(),
      ][0],
      messageKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const config = { ...options, phones: [...options.phones] };
    const decoder = createLoginDecoder(config);
    config.phones[0] = "15555550200";
    const raw = Buffer.from(JSON.stringify(payload));
    expect(decoder(raw, signed(raw), now)).toEqual(result);
    expect(
      decoder(Buffer.concat([raw, Buffer.from(" ")]), signed(raw), now),
    ).toBeNull();
  });

  it.each(["Entrar ahora", "quiero entrar", "", "Entrar!"])(
    "rejects non-command %j",
    (body) => {
      const payload = fixture();
      payload.message.text.body = body;
      expect(decode(payload)).toBeNull();
    },
  );

  it.each([
    ["plan_si", "approvePlan"],
    ["plan_no", "discardPlan"],
    ["google_si", "googleAnswer"],
    ["google_no", "googleAnswer"],
    ["Aprobar todo", null],
    ["entrar", null],
    ["Vincular Google", null],
  ])("a button %j only means its fixed answer", (id, kind) => {
    const payload = fixture();
    const raw = Buffer.from(
      JSON.stringify({
        ...payload,
        message: {
          ...payload.message,
          type: "interactive",
          interactive: { type: "button_reply", button_reply: { id } },
        },
      }),
    );
    const message = createOperatorDecoder(options)(raw, signed(raw), now);
    expect(message?.operation?.kind ?? null).toBe(kind);
    if (kind) expect(message?.command).toBe("operacion");
    if (kind === "googleAnswer")
      expect(message?.operation).toEqual({
        kind: "googleAnswer",
        accept: id === "google_si",
      });
  });

  it.each([
    ["google_si:0b9e3c1a-2f4d-4e5a-8b6c-7d8e9f0a1b2c", true],
    ["google_no:0b9e3c1a-2f4d-4e5a-8b6c-7d8e9f0a1b2c", false],
    ["google_si:no-es-un-id", null],
    ["google_si:0B9E3C1A-2F4D-4E5A-8B6C-7D8E9F0A1B2C", null],
    ["plan_si:0b9e3c1a-2f4d-4e5a-8b6c-7d8e9f0a1b2c", null],
  ])(
    "a Google button %j carries the id of its own confirmation",
    (id, accept) => {
      const payload = fixture();
      const raw = Buffer.from(
        JSON.stringify({
          ...payload,
          message: {
            ...payload.message,
            type: "interactive",
            interactive: { type: "button_reply", button_reply: { id } },
          },
        }),
      );
      const message = createOperatorDecoder(options)(raw, signed(raw), now);
      if (accept === null) expect(message).toBeNull();
      else
        expect(message).toMatchObject({
          command: "operacion",
          operation: {
            kind: "googleAnswer",
            accept,
            prompt: "0b9e3c1a-2f4d-4e5a-8b6c-7d8e9f0a1b2c",
          },
        });
    },
  );

  it.each([
    ["Vincular Google", { kind: "googleLink" }],
    ["desvincular google", { kind: "googleUnlink" }],
    ["Sí vincular", { kind: "googleAnswer", accept: true }],
    ["NO VINCULAR", { kind: "googleAnswer", accept: false }],
  ])(
    "Google login text %j is an exact operation, not a plan answer",
    (text, operation) => {
      const payload = fixture();
      payload.message.text.body = text;
      const raw = Buffer.from(JSON.stringify(payload));
      expect(
        createOperatorDecoder(options)(raw, signed(raw), now),
      ).toMatchObject({ command: "operacion", operation });
    },
  );

  it("rejects interactive button ids even when they say Entrar", () => {
    const payload = fixture();
    expect(
      decode({
        ...payload,
        message: {
          ...payload.message,
          type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: "Entrar" } },
        },
      }),
    ).toBeNull();
  });

  it.each([-300001, 60001])("rejects time outside the window %i", (offset) => {
    expect(decode(fixture(), new Date(now.getTime() - offset))).toBeNull();
  });
  it.each([-300000, 60000])("accepts exact time boundary %i", (offset) => {
    expect(decode(fixture(), new Date(now.getTime() - offset))).not.toBeNull();
  });

  it("rejects wrong account, unauthorized patient, passive, history and forged identity", () => {
    const payload = fixture();
    for (const patch of [
      { phone_number_id: "200000000" },
      {
        message: {
          ...payload.message,
          from: "15555550200",
          operatorId: "chosen",
          businessId: options.businessId,
        },
      },
      {
        message: {
          ...payload.message,
          kapso: { direction: "inbound", passive: true },
        },
      },
      {
        message: {
          ...payload.message,
          kapso: { direction: "inbound", origin: "history_sync" },
        },
      },
      { message: { ...payload.message, kapso: { direction: "outbound" } } },
    ])
      expect(decode({ ...payload, ...patch })).toBeNull();
  });
});

describe("operator text delivery (mock transport only)", () => {
  it("aborts a stalled transport after five seconds without retrying", async () => {
    vi.useFakeTimers();
    const transport = vi.fn((_url: string, request: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => reject(new Error()));
      });
    });
    vi.stubGlobal("fetch", transport);
    const delivery = sendKapsoText(
      "synthetic-key",
      options.phoneNumberId,
      "15555550100",
      "Hola",
    );
    const rejected = expect(delivery).rejects.toThrow(
      "Business text delivery failed",
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    expect(transport).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps only a well-formed WhatsApp id, for the typing indicator", () => {
    for (const [id, kept] of [
      ["wamid.HBgLMTU1NTU1NTAxMDAVAgASGBQzQUJD", true],
      ["not-a-wamid", false],
    ] as const) {
      const payload = fixture();
      payload.message.text.body = "¿qué tengo hoy?";
      (payload.message as { id: string }).id = id;
      const raw = Buffer.from(JSON.stringify(payload));
      const message = createOperatorDecoder(options)(raw, signed(raw), now);
      expect(message?.waMessageId).toBe(kept ? id : undefined);
    }
  });

  it("typing indicator marks the message read and shows typing", async () => {
    const transport = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", transport);
    await sendKapsoTyping("k", options.phoneNumberId, "wamid.ABCDEFGH12");
    expect(JSON.parse(transport.mock.calls[0]?.[1].body)).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.ABCDEFGH12",
      typing_indicator: { type: "text" },
    });
  });

  it("a plan goes with exactly the Sí/No buttons; too long goes as plain text", async () => {
    const transport = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", transport);
    await sendKapsoPlan("k", options.phoneNumberId, "15555550100", "*Plan*");
    await sendKapsoPlan(
      "k",
      options.phoneNumberId,
      "15555550100",
      "x".repeat(1025),
    );
    const [first, second] = transport.mock.calls.map(([, r]) =>
      JSON.parse(r.body),
    );
    expect(first).toMatchObject({
      type: "interactive",
      interactive: { type: "button", body: { text: "*Plan*" } },
    });
    expect(
      first.interactive.action.buttons.map(
        (b: { reply: { id: string } }) => b.reply.id,
      ),
    ).toEqual(["plan_si", "plan_no"]);
    expect(second.type).toBe("text");
    await sendKapsoGoogleLink(
      "k",
      options.phoneNumberId,
      "15555550100",
      "¿Vinculo?",
    );
    const google = JSON.parse(transport.mock.calls[2]?.[1].body);
    expect(
      google.interactive.action.buttons.map(
        (b: { reply: { id: string } }) => b.reply.id,
      ),
    ).toEqual(["google_si", "google_no"]);
  });

  it("sends one Spanish plain text request to fixed v24 with redirects disabled", async () => {
    const transport = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", transport);
    await sendKapsoText(
      "synthetic-key",
      options.phoneNumberId,
      "15555550100",
      "Entra en https://example.test/panel",
    );
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, request] = transport.mock.calls[0] ?? [];
    expect(url).toBe(
      `https://api.kapso.ai/meta/whatsapp/v24.0/${options.phoneNumberId}/messages`,
    );
    expect(request).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(request.body)).toMatchObject({
      to: "15555550100",
      type: "text",
      text: {
        preview_url: false,
        body: "Entra en https://example.test/panel",
      },
    });
  });

  it.each(["network", "http"])(
    "does not retry %s failures or leak details",
    async (kind) => {
      const transport = vi.fn();
      if (kind === "network")
        transport.mockRejectedValue(new Error("secret provider detail"));
      else
        transport.mockResolvedValue(
          new Response("secret provider detail", { status: 503 }),
        );
      vi.stubGlobal("fetch", transport);
      await expect(
        sendKapsoText(
          "synthetic-key",
          options.phoneNumberId,
          "15555550100",
          "Hola",
        ),
      ).rejects.toThrow("Business text delivery failed");
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );
});

describe("prospectos (ADR 0017)", () => {
  const stranger = () => {
    const payload = fixture();
    payload.message.from = "5215599998888";
    payload.message.text.body = "Hola, quiero probar";
    return Buffer.from(JSON.stringify(payload));
  };

  it("cerrado: un número desconocido se ignora aunque venga firmado", () => {
    const raw = stranger();
    expect(createOperatorDecoder(options)(raw, signed(raw), now)).toBeNull();
  });

  it("abierto: lo acepta con su operatorId opaco y su teléfono", () => {
    const raw = stranger();
    const message = createOperatorDecoder({ ...options, open: true })(
      raw,
      signed(raw),
      now,
    );
    const [entry] = operatorDirectory(
      options.businessId,
      options.phoneNumberId,
      ["5215599998888"],
    );
    expect(message).toMatchObject({
      operatorId: entry?.[0],
      phone: "5215599998888",
      command: "operacion",
      operation: { kind: "proposal", text: "Hola, quiero probar" },
    });
  });

  it("abierto: sin firma válida no entra nadie; una operadora fija no lleva teléfono", () => {
    const raw = stranger();
    const open = createOperatorDecoder({ ...options, open: true });
    expect(
      open(raw, { ...signed(raw), "x-webhook-signature": "0".repeat(64) }, now),
    ).toBeNull();
    const own = Buffer.from(JSON.stringify(fixture()));
    const message = open(own, signed(own), now);
    expect(message?.command).toBe("entrar");
    expect(message).not.toHaveProperty("phone");
  });
});

describe("número canónico (API_V1=on)", () => {
  const from = (phone: string) => {
    const payload = fixture();
    payload.message.from = phone;
    payload.message.text.body = "Hola";
    return Buffer.from(JSON.stringify(payload));
  };
  const idOf = (phone: string, canonical: boolean) =>
    [
      ...operatorDirectory(options.businessId, options.phoneNumberId, [phone], {
        canonical,
      }).keys(),
    ][0];

  it("52…, 521… y +52 dan un solo operatorId; sin la opción, como hoy", () => {
    expect(idOf("525599998888", true)).toBe(idOf("5215599998888", true));
    expect(idOf("+525599998888", true)).toBe(idOf("5215599998888", true));
    expect(idOf("525599998888", false)).not.toBe(idOf("5215599998888", false));
    // Otros países no cambian.
    expect(idOf("15555550100", true)).toBe(idOf("15555550100", false));
  });

  it("la entrada de Kapso con 521 calcula el mismo id que la app con 52", () => {
    const open = createOperatorDecoder({
      ...options,
      open: true,
      canonical: true,
    });
    const a = from("5215599998888");
    const b = from("525599998888");
    const first = open(a, signed(a), now);
    const second = open(b, signed(b), now);
    expect(first?.operatorId).toBe(idOf("525599998888", true));
    expect(second?.operatorId).toBe(first?.operatorId);
    // Se le responde al número tal como llegó.
    expect(first).toMatchObject({ phone: "5215599998888" });
  });
});
