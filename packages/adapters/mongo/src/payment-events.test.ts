import type { PaymentEvent } from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { eventOperations } from "./payments/events.js";
import type { PaymentContext } from "./payments/indexes.js";

// Búsqueda del cobro de un webhook de pago (sin Mongo: solo la forma de la consulta).
const scope = { businessId: "b", mode: "live" as const };
const event: PaymentEvent = {
  id: "e",
  transactionId: "01CCCCCCCCCCCCCCCCCCCCCCCC",
  amountMinor: 55000,
  apiKeyId: "",
  bankAccountId: "",
  datePaid: 1,
};

function context(findOne: ReturnType<typeof vi.fn>) {
  return {
    scope,
    charges: { findOne },
    events: {},
    key: (id: string) => JSON.stringify([scope.businessId, scope.mode, id]),
  } as unknown as PaymentContext;
}

describe("findEventCharge", () => {
  it("QR sin metadata: cae al IDC guardado, solo en un QR aún sin pago", async () => {
    const findOne = vi.fn(async (_query: unknown): Promise<unknown> => null);
    const qrCharge = { id: "abcdef0123456789" };
    findOne
      .mockResolvedValueOnce(null) // por transactionId
      .mockResolvedValueOnce(qrCharge); // por IDC
    const found = await eventOperations(context(findOne)).findEventCharge({
      ...event,
      codiQrId: "35a13c183a",
    });
    expect(found).toBe(qrCharge);
    expect(findOne).toHaveBeenNthCalledWith(1, {
      ...scope,
      transactionId: event.transactionId,
    });
    expect(findOne).toHaveBeenNthCalledWith(2, {
      ...scope,
      payMethod: "qr",
      codiId: "35a13c183a",
      approvedAt: { $type: "string" },
      status: { $in: ["pending", "expired"] },
      transactionId: { $exists: false },
    });
  });

  it("con chargeId lo usa primero y, si no aparece, prueba el IDC", async () => {
    const findOne = vi.fn(async (_query: unknown): Promise<unknown> => null);
    await eventOperations(context(findOne)).findEventCharge({
      ...event,
      chargeId: "abcdef0123456789",
      codiQrId: "35a13c183a",
    });
    expect(findOne).toHaveBeenCalledTimes(3);
    expect(findOne.mock.calls[1]?.[0]).toMatchObject({
      _id: JSON.stringify(["b", "live", "abcdef0123456789"]),
    });
    expect(findOne.mock.calls[2]?.[0]).toMatchObject({ codiId: "35a13c183a" });
  });

  it("sin chargeId ni IDC no adivina", async () => {
    const findOne = vi.fn(async (_query: unknown): Promise<unknown> => null);
    expect(
      await eventOperations(context(findOne)).findEventCharge(event),
    ).toBeNull();
    expect(findOne).toHaveBeenCalledTimes(1);
  });
});
