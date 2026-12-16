import { createHmac } from "node:crypto";
import type { Charge } from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { createPeyGateway, createPeyReceiver } from "./index.js";

const now = new Date("2026-12-08T12:00:00Z");
const key = Buffer.alloc(32, 7);
const apiKeyId = "01AAAAAAAAAAAAAAAAAAAAAAAA";
const bankAccountId = "01BBBBBBBBBBBBBBBBBBBBBBBB";
const transactionId = "01CCCCCCCCCCCCCCCCCCCCCCCC";
const payload = {
  type: "codi.pn.payment_received",
  apiKeyId,
  bankAccountId,
  transactionId,
  amount: 12.34,
  datePaid: now.getTime() / 1000,
  metadata: { externalMetadata: { chargeId: "abcdef0123456789" } },
};
function delivery(data: unknown = payload, at = now) {
  const raw = Buffer.from(JSON.stringify(data));
  const timestamp = String(at.getTime() / 1000);
  const signature = createHmac("sha256", key)
    .update(`msg_1.${timestamp}.`)
    .update(raw)
    .digest("base64");
  return {
    raw,
    headers: {
      "webhook-id": "msg_1",
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    },
  };
}
const receiver = createPeyReceiver({
  secret: `whsec_${key.toString("base64")}`,
  apiKeyId,
  bankAccountId,
});
describe("PEY signed events", () => {
  it("binds raw body, timestamp, event and bank identity", () => {
    const { raw, headers } = delivery();
    expect(receiver(raw, headers, now)).toMatchObject({
      kind: "event",
      event: { amountMinor: 1234, transactionId, chargeId: "abcdef0123456789" },
    });
    expect(
      receiver(Buffer.concat([raw, Buffer.from(" ")]), headers, now).kind,
    ).toBe("invalid");
    expect(receiver(raw, headers, new Date(now.getTime() + 301000)).kind).toBe(
      "invalid",
    );
    expect(receiver(raw, { ...headers, "Webhook-Id": "msg_1" }, now).kind).toBe(
      "invalid",
    );
    const wrong = delivery({ ...payload, bankAccountId: apiKeyId });
    expect(receiver(wrong.raw, wrong.headers, now).kind).toBe("invalid");
  });
  it.each([0, -1, 0.001, "1e3", 1000001])(
    "rejects nonexact or out of range amount %s",
    (amount) => {
      const event = delivery({ ...payload, amount });
      expect(receiver(event.raw, event.headers, now).kind).toBe("invalid");
    },
  );
  it("ignores other event types and supports signature rotation", () => {
    const event = delivery({ ...payload, type: "other" });
    expect(receiver(event.raw, event.headers, now).kind).toBe("ignored");
    const good = delivery();
    expect(
      receiver(
        good.raw,
        {
          ...good.headers,
          "webhook-signature": `v1,${Buffer.alloc(32).toString("base64")} ${good.headers["webhook-signature"]}`,
        },
        now,
      ).kind,
    ).toBe("event");
  });
});
describe("PEY events without configured IDs", () => {
  const open = createPeyReceiver({ secret: `whsec_${key.toString("base64")}` });
  it("still requires the signature and records the IDs pey reports", () => {
    const signed = delivery();
    const result = open(signed.raw, signed.headers, now);
    expect(result).toMatchObject({
      kind: "event",
      event: { apiKeyId, bankAccountId, transactionId },
    });
    const other = delivery({
      ...payload,
      apiKeyId: "01DDDDDDDDDDDDDDDDDDDDDDDD",
      bankAccountId: "<script>",
    });
    expect(open(other.raw, other.headers, now)).toMatchObject({
      kind: "event",
      event: { apiKeyId: "01DDDDDDDDDDDDDDDDDDDDDDDD", bankAccountId: "" },
    });
    expect(
      open(
        signed.raw,
        { ...signed.headers, "webhook-signature": "v1,AAAA" },
        now,
      ),
    ).toEqual({ kind: "invalid", status: 401 });
    // Con IDs configurados, un evento de otra cuenta se sigue rechazando.
    expect(receiver(other.raw, other.headers, now)).toEqual({
      kind: "invalid",
      status: 401,
    });
  });
});

describe("PEY events paid into a tenant's own account (BANK_ROUTING)", () => {
  const tenantAccount = "01EEEEEEEEEEEEEEEEEEEEEEEE";
  const routed = createPeyReceiver({
    secret: `whsec_${key.toString("base64")}`,
    apiKeyId,
    bankAccountId,
    tenantAccounts: true,
  });
  it("hands the signed tenant account to the caller instead of a blind 401", () => {
    const signed = delivery({ ...payload, bankAccountId: tenantAccount });
    expect(routed(signed.raw, signed.headers, now)).toMatchObject({
      kind: "tenant",
      bankAccountId: tenantAccount,
      event: { transactionId, amountMinor: 1234, bankAccountId: tenantAccount },
    });
    // Sin la opción sigue siendo 401 (comportamiento anterior).
    expect(receiver(signed.raw, signed.headers, now)).toEqual({
      kind: "invalid",
      status: 401,
    });
    // La cuenta de la plataforma sigue siendo un evento normal.
    const platform = delivery();
    expect(routed(platform.raw, platform.headers, now).kind).toBe("event");
  });
  it("still requires signature, API key and a well-formed account", () => {
    const signed = delivery({ ...payload, bankAccountId: tenantAccount });
    expect(
      routed(
        signed.raw,
        { ...signed.headers, "webhook-signature": "v1,AAAA" },
        now,
      ),
    ).toEqual({ kind: "invalid", status: 401 });
    for (const data of [
      { ...payload, bankAccountId: tenantAccount, apiKeyId: tenantAccount },
      { ...payload, bankAccountId: "<script>" },
      { ...payload, bankAccountId: undefined },
      { ...payload, bankAccountId: 42 },
    ]) {
      const event = delivery(data);
      expect(routed(event.raw, event.headers, now)).toEqual({
        kind: "invalid",
        status: 401,
      });
    }
    const qr = delivery({
      ...payload,
      type: "codi.qr.payment_received",
      bankAccountId: tenantAccount,
      codiQrId: "35a13c183a",
    });
    expect(routed(qr.raw, qr.headers, now)).toMatchObject({
      kind: "tenant",
      event: { codiQrId: "35a13c183a" },
    });
  });
});

describe("PEY transport", () => {
  const charge: Charge = {
    id: "abcdef0123456789",
    operatorId: "op",
    patient: {
      alias: "Test",
      phone: "5512345678",
      consent: true,
      reminders: true,
    },
    amountMinor: 1234,
    concept: "Consulta",
    appointmentAt: now.toISOString(),
    createdAt: now.toISOString(),
    draftExpiresAt: now.toISOString(),
    status: "sending",
    attendance: "scheduled",
    approvedAt: now.toISOString(),
  };
  it("sends exact approved immutable request once and classifies uncertainty", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("timeout"));
    const gateway = createPeyGateway({
      apiKey: "test-key",
      bankAccountId,
      transport,
    });
    expect(await gateway.create(charge)).toEqual({ status: "unknown" });
    expect(transport).toHaveBeenCalledTimes(1);
    const call = transport.mock.calls[0];
    expect(call?.[0]).toBe("https://api.pey.mx/codi/pn");
    expect(call?.[1]?.redirect).toBe("error");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      amount: 12.34,
      bankAccountId,
      metadata: { chargeId: charge.id },
    });
    expect(await gateway.create({ ...charge, status: "draft" })).toEqual({
      status: "rejected",
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("without a bank account ID lets pey use the account linked to the API key", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("timeout"));
    await createPeyGateway({ apiKey: "test-key", transport }).create(charge);
    const body = JSON.parse(String(transport.mock.calls[0]?.[1]?.body));
    expect(body).not.toHaveProperty("bankAccountId");
    expect(body.phoneNumber).toBe("5512345678");
    expect(() =>
      createPeyGateway({ apiKey: "test-key", bankAccountId: "x", transport }),
    ).toThrow();
  });

  it("a rejection carries pey's reason, without long numbers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const transport = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          error: {
            type: "INVALID_BANK_ACCOUNT",
            message: "No CoDi account for 058580236233200146 <b>",
          },
        },
        { status: 400 },
      ),
    );
    expect(
      await createPeyGateway({ apiKey: "test-key", transport }).create(charge),
    ).toEqual({
      status: "rejected",
      reason: "INVALID_BANK_ACCOUNT: No CoDi account for - b",
    });
  });

  it("201 with valid IDs is accepted and logs one line without personal data", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { transactionId, codiId: "12345678901234567890" },
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }, { status: 200 }));
    const gateway = createPeyGateway({
      apiKey: "test-key",
      bankAccountId,
      transport,
    });
    expect(await gateway.create(charge)).toMatchObject({ status: "accepted" });
    expect(await gateway.create(charge)).toEqual({ status: "unknown" });
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toMatch(
      /^pey codi\.pn: charge=\w{8} accepted http=201 ms=\d+$/,
    );
    expect(lines[1]).toMatch(/unknown http=200 body=ok ms=/);
    expect(lines.join(" ")).not.toContain(charge.patient.phone);
    log.mockRestore();
  });

  it("requires valid response IDs; queries never create", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ transactionId, codiId: "12345678901234567890" }),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: transactionId,
          amount: 12.34,
          status: "PAID",
          currency: "MXN",
          paymentMethod: "CODI",
          payableType: "API_CODI_PN",
        }),
      );
    const gateway = createPeyGateway({
      apiKey: "test-key",
      bankAccountId,
      transport,
    });
    expect(await gateway.create(charge)).toMatchObject({
      status: "accepted",
      transactionId,
    });
    expect(await gateway.get(transactionId)).toMatchObject({
      amountMinor: 1234,
      status: "PAID",
    });
    expect(transport.mock.calls[1]?.[1]?.method).toBe("GET");
    expect(await gateway.get("../unsafe")).toBeNull();
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe("PEY CoDi QR", () => {
  const charge: Charge = {
    id: "abcdef0123456789",
    operatorId: "op",
    patient: {
      alias: "Test",
      phone: "5512345678",
      consent: true,
      reminders: true,
    },
    amountMinor: 55000,
    concept: "Consulta con un concepto que pasa de cuarenta letras",
    appointmentAt: now.toISOString(),
    createdAt: now.toISOString(),
    draftExpiresAt: now.toISOString(),
    status: "sending",
    attendance: "scheduled",
    approvedAt: now.toISOString(),
    payMethod: "qr",
  };
  it("creates a 10-minute QR with our chargeId and returns the image", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { id: "35a13c183a", qrString: "x", qrImage: "iVBORw0KGgo=" },
          { status: 201 },
        ),
      );
    const gateway = createPeyGateway({ apiKey: "test-key", transport });
    expect(await gateway.createQr?.(charge)).toEqual({
      status: "accepted",
      qrId: "35a13c183a",
      image: "iVBORw0KGgo=",
    });
    const call = transport.mock.calls[0];
    expect(call?.[0]).toBe("https://api.pey.mx/codi/qr");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      amount: 550,
      expiration: 600,
      generateImage: true,
      metadata: { chargeId: "abcdef0123456789" },
    });
    expect(JSON.parse(String(call?.[1]?.body)).concept).toHaveLength(40);
    expect(await gateway.createQr?.({ ...charge, status: "offered" })).toEqual({
      status: "rejected",
    });
  });
  it("accepts the signed QR payment event with its QR id", () => {
    const qr = delivery({
      ...payload,
      type: "codi.qr.payment_received",
      codiQrId: "35a13c183a",
    });
    expect(receiver(qr.raw, qr.headers, now)).toMatchObject({
      kind: "event",
      event: {
        transactionId,
        codiQrId: "35a13c183a",
        chargeId: "abcdef0123456789",
      },
    });
    const other = delivery({ ...payload, type: "payment_link.updated" });
    expect(receiver(other.raw, other.headers, now).kind).toBe("ignored");
  });
});
