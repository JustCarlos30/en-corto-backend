import { createHmac } from "node:crypto";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDeliveryFailureDecoder,
  createKapsoPatientSender,
  createPatientDecoder,
  deliveryFailureLine,
} from "./index.js";
import { crc32 } from "./whatsapp-image.js";

// Datos inventados: número de negocio, llave y wamid de prueba.

const WAMID =
  "wamid.HBgMNTIxNTUwMDAwMTExMRUCABIYFjNFQjBBQkNERUYwMTIzNDU2Nzg5AA==";
const options = {
  apiKey: "kapso-key",
  phoneNumberId: "123456",
  language: "es_MX",
  templates: {},
};

afterEach(() => vi.unstubAllGlobals());

type Call = [string, RequestInit];
const calls = (fetch: ReturnType<typeof vi.fn>) =>
  fetch.mock.calls as unknown as Call[];

describe("acuse de leído y «escribiendo…» (D28)", () => {
  it("leído + escribiendo: URL del proxy de Meta, X-API-Key y el cuerpo exacto", async () => {
    const fetch = vi.fn(async () => new Response('{"success":true}'));
    vi.stubGlobal("fetch", fetch);
    const log = vi.fn();
    await createKapsoPatientSender({ ...options, log }).markRead?.(WAMID, true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = calls(fetch)[0] as Call;
    expect(url).toBe(
      "https://api.kapso.ai/meta/whatsapp/v24.0/123456/messages",
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "X-API-Key": "kapso-key",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: WAMID,
      typing_indicator: { type: "text" },
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(log).not.toHaveBeenCalled();
  });

  it("solo leído: sin typing_indicator", async () => {
    const fetch = vi.fn(async () => new Response('{"success":true}'));
    vi.stubGlobal("fetch", fetch);
    await createKapsoPatientSender(options).markRead?.(WAMID, false);
    expect(JSON.parse(String((calls(fetch)[0] as Call)[1].body))).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: WAMID,
    });
  });

  it.each([
    ["4xx", async () => new Response("", { status: 400 }), "status=400"],
    ["5xx", async () => new Response("", { status: 503 }), "status=503"],
    [
      "red",
      async () => {
        throw new TypeError("fetch failed");
      },
      "error=TypeError",
    ],
    [
      "tiempo",
      async () => {
        throw new DOMException("timeout", "TimeoutError");
      },
      "error=TimeoutError",
    ],
  ])(
    "una falla (%s) se traga y deja una línea sin el wamid",
    async (_, impl, reason) => {
      vi.stubGlobal("fetch", vi.fn(impl));
      const log = vi.fn();
      await expect(
        createKapsoPatientSender({ ...options, log }).markRead?.(WAMID, true),
      ).resolves.toBeUndefined();
      expect(log).toHaveBeenCalledWith(
        "patient-read",
        `Patient read receipt failed: ${reason} typing=true`,
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain("wamid");
    },
  );

  it("un id que no es wamid no sale", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const log = vi.fn();
    await createKapsoPatientSender({ ...options, log }).markRead?.(
      "no es un id",
      false,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      "patient-read",
      "Patient read receipt failed: invalid typing=false",
    );
  });
});

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

/** PNG gris de 1 bit, 8×2 (como el QR de pey). */
function oneBitPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 1;
  ihdr[9] = 0;
  const rows = Buffer.from([0, 0b10101010, 0, 0b01010101]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("QR al paciente", () => {
  it("convierte el PNG de 1 bit a RGB de 8 bits antes de subirlo (131053)", async () => {
    const uploads: { type: unknown; file: Blob }[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/media")) {
        const form = init.body as FormData;
        uploads.push({
          type: form.get("type"),
          file: form.get("file") as Blob,
        });
        return new Response(JSON.stringify({ id: "media-123" }));
      }
      return new Response("{}");
    });
    vi.stubGlobal("fetch", fetch);
    await createKapsoPatientSender(options).sendImage(
      "5500001111",
      `data:image/png;base64,${oneBitPng().toString("base64")}`,
      "Tu código QR",
    );
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.type).toBe("image/png");
    const file = uploads[0]?.file as Blob;
    const bytes = Buffer.from(await file.arrayBuffer());
    expect(bytes[24]).toBe(8); // profundidad
    expect(bytes[25]).toBe(2); // RGB
    const message = JSON.parse(String((calls(fetch)[1] as Call)[1].body));
    expect(message).toMatchObject({
      to: "525500001111",
      type: "image",
      image: { id: "media-123", caption: "Tu código QR" },
    });
  });

  it("una imagen ilegible no se sube: lanza y deja tamaño y bytes mágicos", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const log = vi.fn();
    await expect(
      createKapsoPatientSender({ ...options, log }).sendImage(
        "5500001111",
        Buffer.from("no-es-imagen").toString("base64"),
        "Tu código QR",
      ),
    ).rejects.toThrow(/Invalid image: not_png bytes=12 magic=/);
    expect(fetch).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      "patient-image",
      expect.stringMatching(
        /^Patient image rejected before upload: Invalid image: not_png bytes=12 magic=[0-9a-f]+$/,
      ),
    );
  });
});

const secret = "test-secret";
function webhook(event: string, payload: unknown) {
  const raw = Buffer.from(JSON.stringify(payload));
  return {
    raw,
    headers: {
      "x-webhook-signature": createHmac("sha256", secret)
        .update(raw)
        .digest("hex"),
      "x-webhook-event": event,
      "x-webhook-payload-version": "v2",
      "x-idempotency-key": "delivery-1",
    },
  };
}

// Forma de https://docs.kapso.ai (Event types, payload v2).
const failedPayload = {
  phone_number_id: "123456",
  message: {
    id: "wamid.HBgMNTIxNTUwMDAwMTExMRUCABEYEjk4NzY1NDMyMUFCQ0RFRgA=",
    to: "5215500001111",
    timestamp: "1797000000",
    type: "image",
    kapso: {
      direction: "outbound",
      status: "failed",
      statuses: [
        { status: "sent" },
        {
          status: "failed",
          errors: [
            {
              code: 131053,
              title: "Media upload error",
              message: "Image is invalid. Please check the image properties",
            },
          ],
        },
      ],
    },
  },
  conversation: { phone_number: "5215500001111", phone_number_id: "123456" },
};

describe("estados de entrega (failed / not_sent)", () => {
  const decode = createDeliveryFailureDecoder({
    secret,
    phoneNumberId: "123456",
  });

  it("failed: código, título y últimos 4 dígitos; nunca el texto del error", () => {
    const { raw, headers } = webhook("whatsapp.message.failed", failedPayload);
    const failure = decode(raw, headers);
    expect(failure).toEqual({
      event: "failed",
      code: 131053,
      title: "Media upload error",
      last4: "1111",
    });
    expect(deliveryFailureLine(failure as NonNullable<typeof failure>)).toBe(
      'WhatsApp delivery failed: code=131053 title="Media upload error" to=***1111',
    );
  });

  it("not_sent: error y motivo de message", () => {
    const { raw, headers } = webhook("whatsapp.message.not_sent", {
      phone_number_id: "123456",
      message: {
        id: "7c1a44b2-91de-4c0b-8f35-2e6d7a9b0c13",
        to: "5215500001111",
        status: "not_sent",
        reason: "meta_rejected",
        retryable: true,
        error: { code: 132001, message: "Template name does not exist" },
      },
    });
    expect(decode(raw, headers)).toEqual({
      event: "not_sent",
      code: 132001,
      title: "meta_rejected",
      last4: "1111",
    });
  });

  it("sin firma, de otro número o de otro evento: no es un fallo nuestro", () => {
    const signed = webhook("whatsapp.message.failed", failedPayload);
    expect(
      decode(signed.raw, { ...signed.headers, "x-webhook-signature": "00" }),
    ).toBeNull();
    const other = webhook("whatsapp.message.failed", {
      ...failedPayload,
      phone_number_id: "999999",
    });
    expect(decode(other.raw, other.headers)).toBeNull();
    for (const event of [
      "whatsapp.message.sent",
      "whatsapp.message.delivered",
      "whatsapp.message.read",
      "whatsapp.message.received",
    ]) {
      const w = webhook(event, failedPayload);
      expect(decode(w.raw, w.headers)).toBeNull();
    }
  });

  it("un estado nunca se lee como mensaje entrante del paciente", () => {
    const now = new Date(1797000000 * 1000);
    for (const event of [
      "whatsapp.message.sent",
      "whatsapp.message.delivered",
      "whatsapp.message.read",
      "whatsapp.message.failed",
      "whatsapp.message.not_sent",
    ]) {
      const w = webhook(event, failedPayload);
      expect(
        createPatientDecoder({
          secret,
          phoneNumberId: "123456",
          mode: "live",
        })(w.raw, w.headers, now),
      ).toBeNull();
    }
  });
});

describe("decodificador del paciente: wamid para el acuse", () => {
  it("lleva el wamid del mensaje entrante", () => {
    const now = new Date(1797000000 * 1000);
    const { raw, headers } = webhook("whatsapp.message.received", {
      phone_number_id: "123456",
      message: {
        id: WAMID,
        from: "5215500001111",
        timestamp: "1797000000",
        type: "text",
        text: { body: "Hola" },
        kapso: { direction: "inbound", origin: "cloud_api" },
      },
      conversation: {
        phone_number: "5215500001111",
        phone_number_id: "123456",
      },
    });
    expect(
      createPatientDecoder({ secret, phoneNumberId: "123456", mode: "live" })(
        raw,
        headers,
        now,
      ),
    ).toMatchObject({ phone: "5500001111", waMessageId: WAMID });
  });
});

describe("decodificador del paciente: archivos (D36)", () => {
  const now = new Date(1797000000 * 1000);
  const inbound = (message: Record<string, unknown>) =>
    webhook("whatsapp.message.received", {
      phone_number_id: "123456",
      message: {
        id: WAMID,
        from: "5215500001111",
        timestamp: "1797000000",
        kapso: { direction: "inbound", origin: "cloud_api" },
        ...message,
      },
      conversation: {
        phone_number: "5215500001111",
        phone_number_id: "123456",
      },
    });
  const decode = (w: ReturnType<typeof inbound>) =>
    createPatientDecoder({ secret, phoneNumberId: "123456", mode: "live" })(
      w.raw,
      w.headers,
      now,
    );

  it("una imagen con pie de foto llega como archivo, sin id ni texto", () => {
    const decoded = decode(
      inbound({
        type: "image",
        image: { id: "media-123", caption: "Ya pague mira" },
      }),
    );
    expect(decoded).toMatchObject({
      phone: "5500001111",
      input: { kind: "media" },
    });
    expect(JSON.stringify(decoded)).not.toContain("media-123");
    expect(JSON.stringify(decoded)).not.toContain("Ya pague");
  });

  it("documento y audio también; un archivo sin id válido no", () => {
    expect(
      decode(inbound({ type: "document", document: { id: "doc-1" } }))?.input,
    ).toEqual({ kind: "media" });
    expect(
      decode(inbound({ type: "audio", audio: { id: "aud-1" } }))?.input,
    ).toEqual({ kind: "media" });
    expect(
      decode(inbound({ type: "image", image: { id: "../x" } })),
    ).toBeNull();
    expect(
      decode(inbound({ type: "sticker", sticker: { id: "s1" } })),
    ).toBeNull();
  });
});
