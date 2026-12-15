import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mexicanForms, mexicanKey, sameSender } from "./http.js";
import {
  createKapsoReceiver,
  createOperatorDecoder,
  createPatientDecoder,
  createPatientOptOutDecoder,
  operatorDirectory,
} from "./index.js";

// Un celular de México llega de WhatsApp como 52… o 521…: es el mismo remitente.
// Solo números sintéticos.

const now = new Date("2026-12-08T12:00:00Z");
const base = {
  businessId: "test",
  phoneNumberId: "1234",
  secret: "test-secret",
  mode: "preview" as const,
};
const SHORT = "525500001111";
const LONG = "5215500001111";

function inbound(
  from: string,
  body: string,
  extra: Record<string, unknown> = {},
) {
  const raw = Buffer.from(
    JSON.stringify({
      phone_number_id: base.phoneNumberId,
      message: {
        id: `wamid.${from}-${body.length}`,
        from,
        timestamp: String(now.getTime() / 1000),
        type: "text",
        text: { body },
        kapso: { direction: "inbound", origin: "cloud_api" },
        ...extra,
      },
      conversation: { phone_number: from, phone_number_id: base.phoneNumberId },
    }),
  );
  const headers = {
    "x-webhook-signature": createHmac("sha256", base.secret)
      .update(raw)
      .digest("hex"),
    "x-webhook-event": "whatsapp.message.received",
    "x-webhook-payload-version": "v2",
    "x-idempotency-key": `delivery-${from}`,
  };
  return { raw, headers };
}

describe("formas de un celular de México", () => {
  it("52… y 521… son el mismo; otros países no se tocan", () => {
    expect(mexicanKey(LONG)).toBe(SHORT);
    expect(mexicanKey(SHORT)).toBe(SHORT);
    expect(sameSender(SHORT, LONG)).toBe(true);
    expect(sameSender("525500001112", LONG)).toBe(false);
    expect(mexicanKey("15555550100")).toBe("15555550100");
    expect(sameSender("15555550100", "115555550100")).toBe(false);
    expect(mexicanForms(LONG)).toEqual([LONG, SHORT]);
    expect(mexicanForms(SHORT)).toEqual([SHORT, LONG]);
    expect(mexicanForms("15555550100")).toEqual(["15555550100"]);
  });

  it.each([
    [SHORT, LONG],
    [LONG, SHORT],
    [LONG, LONG],
    [SHORT, SHORT],
  ])("el receptor de %s acepta un mensaje de %s", (recipient, from) => {
    const message = inbound(from, "Hola");
    const decoded = createKapsoReceiver({ ...base, recipient }).decode(
      message.raw,
      message.headers,
    );
    expect(decoded.kind).toBe("reply");
  });

  it("el receptor sigue rechazando otro número", () => {
    const message = inbound("5215500001112", "Hola");
    expect(
      createKapsoReceiver({ ...base, recipient: SHORT }).decode(
        message.raw,
        message.headers,
      ).kind,
    ).toBe("ignored");
  });

  it.each([SHORT, LONG])(
    "paciente que escribe desde %s: mismos 10 dígitos",
    (from) => {
      const text = inbound(from, "hola");
      expect(
        createPatientDecoder(base)(text.raw, text.headers, now),
      ).toMatchObject({ phone: "5500001111", input: { kind: "text" } });
      const baja = inbound(from, "BAJA");
      expect(
        createPatientOptOutDecoder(base)(baja.raw, baja.headers, now),
      ).toBe("5500001111");
    },
  );

  it("un número de otro país no es paciente", () => {
    const text = inbound("15555550100", "BAJA");
    expect(createPatientDecoder(base)(text.raw, text.headers, now)).toBeNull();
    expect(
      createPatientOptOutDecoder(base)(text.raw, text.headers, now),
    ).toBeNull();
  });

  it.each([
    [SHORT, LONG],
    [LONG, SHORT],
  ])("operadora fija dada de alta como %s escribe desde %s", (stored, from) => {
    const decode = createOperatorDecoder({ ...base, phones: [stored] });
    const [entry] = operatorDirectory(base.businessId, base.phoneNumberId, [
      stored,
    ]);
    const message = inbound(from, "Entrar");
    expect(decode(message.raw, message.headers, now)).toMatchObject({
      operatorId: entry?.[0],
      command: "entrar",
    });
    // Abierto (prospectos) también: sigue siendo la operadora fija.
    const open = createOperatorDecoder({
      ...base,
      phones: [stored],
      open: true,
    });
    const again = open(message.raw, message.headers, now);
    expect(again?.operatorId).toBe(entry?.[0]);
    expect(again).not.toHaveProperty("phone");
  });

  it("cuenta propia dada de alta como 521… escribe desde 52…: se reconoce", () => {
    const [account] = operatorDirectory(base.businessId, base.phoneNumberId, [
      LONG,
    ]);
    const [stranger] = operatorDirectory(base.businessId, base.phoneNumberId, [
      SHORT,
    ]);
    const message = inbound(SHORT, "Hola");
    const known = createOperatorDecoder({
      ...base,
      phones: [],
      open: true,
      known: (id) => id === account?.[0],
    })(message.raw, message.headers, now);
    expect(known).toMatchObject({ operatorId: account?.[0], phone: LONG });
    // Sin cuenta en ninguna forma: el número tal como llegó.
    const unknown = createOperatorDecoder({
      ...base,
      phones: [],
      open: true,
      known: () => false,
    })(message.raw, message.headers, now);
    expect(unknown).toMatchObject({ operatorId: stranger?.[0], phone: SHORT });
  });
});
