import { createHmac } from "node:crypto";
import { createPeyReceiver } from "@encorto/adapter-pey";
import type { Account, PaymentStore } from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { createPaymentReceive } from "./payment-webhook.js";

// Webhook de pey con BANK_ROUTING: la CLABE propia del consultorio dueño del
// cobro se acepta solo si coincide con lo guardado; la firma no cambia.
const now = new Date("2026-12-08T12:00:00Z");
const key = Buffer.alloc(32, 7);
const apiKeyId = "01AAAAAAAAAAAAAAAAAAAAAAAA";
const platformAccount = "01BBBBBBBBBBBBBBBBBBBBBBBB";
const tenantAccount = "01EEEEEEEEEEEEEEEEEEEEEEEE";
const tenant = "c0123456789abcdef0123";
const payload = {
  type: "codi.pn.payment_received",
  apiKeyId,
  bankAccountId: tenantAccount,
  transactionId: "01CCCCCCCCCCCCCCCCCCCCCCCC",
  amount: 550,
  datePaid: now.getTime() / 1000,
};

function delivery(data: unknown = payload) {
  const raw = Buffer.from(JSON.stringify(data));
  const timestamp = String(now.getTime() / 1000);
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

const activeAccount = (over: Partial<Account> = {}): Account => ({
  operatorId: "op1",
  phone: "520000000000",
  status: "activa",
  businessId: tenant,
  bank: { status: "activa", peyId: tenantAccount },
  createdAt: now.toISOString(),
  ...over,
});

function setup(account: Account | null = activeAccount()) {
  const queue = () =>
    ({
      receive: vi.fn(async () => "queued" as const),
    }) as unknown as PaymentStore & { receive: ReturnType<typeof vi.fn> };
  const platform = queue();
  const own = queue();
  const log = vi.fn();
  const receive = createPaymentReceive({
    decode: createPeyReceiver({
      secret: `whsec_${key.toString("base64")}`,
      apiKeyId,
      bankAccountId: platformAccount,
      tenantAccounts: true,
    }),
    platform,
    platformBusinessId: "platform",
    tenants: {
      owner: vi.fn(async () => tenant),
      chargeAccount: vi.fn(async () => ({
        businessId: tenant,
        operatorId: "op1",
      })),
      storeFor: vi.fn(async () => own),
      accounts: { get: vi.fn(async () => account) },
    },
    log,
  });
  return { receive, platform, own, log };
}

describe("pey webhook con cuentas propias", () => {
  it("acepta la cuenta activa guardada del dueño del cobro y encola en su consultorio", async () => {
    const { receive, own, platform } = setup();
    const { raw, headers } = delivery();
    expect(await receive(raw, headers, now)).toEqual({
      status: 200,
      result: "queued",
    });
    expect(own.receive).toHaveBeenCalledWith(
      expect.objectContaining({ bankAccountId: tenantAccount }),
      now,
    );
    expect(platform.receive).not.toHaveBeenCalled();
  });

  it.each([
    ["sin cuenta", null],
    [
      "cuenta de pey distinta",
      activeAccount({
        bank: { status: "activa", peyId: "01FFFFFFFFFFFFFFFFFFFFFFFF" },
      }),
    ],
    [
      "CLABE aún pendiente",
      activeAccount({ bank: { status: "pendiente", peyId: tenantAccount } }),
    ],
    ["todavía prospecto", activeAccount({ status: "prospecto" })],
    [
      "cuenta de otro consultorio",
      activeAccount({ businessId: "c99999999999999999999" }),
    ],
  ])("rechaza con 401 y deja una línea en el log: %s", async (_, account) => {
    const { receive, own, platform, log } = setup(account);
    const { raw, headers } = delivery();
    expect(await receive(raw, headers, now)).toEqual({
      status: 401,
      result: "rejected",
    });
    expect(own.receive).not.toHaveBeenCalled();
    expect(platform.receive).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("la cuenta de la plataforma no necesita consultar cuentas; la firma se sigue exigiendo", async () => {
    const { receive, own } = setup(null);
    const { raw, headers } = delivery({
      ...payload,
      bankAccountId: platformAccount,
    });
    expect((await receive(raw, headers, now)).status).toBe(200);
    expect(own.receive).toHaveBeenCalledTimes(1);
    expect(
      await receive(
        raw,
        { ...headers, "webhook-signature": `v1,${"A".repeat(43)}=` },
        now,
      ),
    ).toEqual({ status: 401, result: "rejected" });
  });

  it("sin cuentas propias (sin BUSINESS_SIGNUP) una cuenta ajena es 401", async () => {
    const platform = {
      receive: vi.fn(async () => "queued" as const),
    } as unknown as PaymentStore;
    const receive = createPaymentReceive({
      decode: createPeyReceiver({
        secret: `whsec_${key.toString("base64")}`,
        bankAccountId: platformAccount,
      }),
      platform,
      log: vi.fn(),
    });
    const { raw, headers } = delivery();
    expect((await receive(raw, headers, now)).status).toBe(401);
  });
});
