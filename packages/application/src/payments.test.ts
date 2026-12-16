import { describe, expect, it, vi } from "vitest";
import {
  type Charge,
  executeOperation,
  MAX_DRAFTS,
  type PaymentEvent,
  type PaymentStore,
  type PaymentTransaction,
  parseOperation,
  paymentMatches,
  reconcilePayment,
  runPaymentMaintenance,
} from "./index.js";

const now = new Date("2026-12-08T12:00:00Z");
const charge: Charge = {
  id: "abcdef0123456789",
  operatorId: "op",
  patient: {
    alias: "Test",
    phone: "5512345678",
    consent: true,
    reminders: true,
  },
  amountMinor: 50000,
  concept: "Consulta",
  appointmentAt: now.toISOString(),
  createdAt: now.toISOString(),
  draftExpiresAt: now.toISOString(),
  approvedAt: now.toISOString(),
  status: "pending",
  attendance: "scheduled",
  transactionId: "transaction",
};
const event: PaymentEvent = {
  id: "event",
  transactionId: "transaction",
  amountMinor: 50000,
  apiKeyId: "api",
  bankAccountId: "bank",
  datePaid: now.getTime() / 1000,
};
const tx: PaymentTransaction = {
  id: "transaction",
  amountMinor: 50000,
  status: "PAID",
  currency: "MXN",
  payableType: "API_CODI_PN",
  paymentMethod: "CODI",
};
function store(overrides: Partial<PaymentStore> = {}): PaymentStore {
  return {
    nextEvent: vi.fn(async () => event),
    findEventCharge: vi.fn(async () => charge),
    settle: vi.fn(async () => true),
    eventResult: vi.fn(),
    expiring: vi.fn(async () => []),
    notification: vi.fn(async () => null),
    pendingNotification: vi.fn(async () => null),
    reminders: vi.fn(async () => []),
    ...overrides,
  } as unknown as PaymentStore;
}
describe("payment evidence", () => {
  it("requires signed event plus matching active transaction, handles late payments", () => {
    expect(paymentMatches(charge, event, tx)).toBe(true);
    expect(paymentMatches({ ...charge, status: "expired" }, event, tx)).toBe(
      true,
    );
    // D24: cancelado con cobro CoDi ya creado, solo con su transacción.
    expect(
      paymentMatches(
        { ...charge, status: "cancelled", transactionId: "transaction" },
        event,
        tx,
      ),
    ).toBe(true);
    const { transactionId: _t, ...withoutTx } = charge;
    expect(
      paymentMatches({ ...withoutTx, status: "cancelled" }, event, tx),
    ).toBe(false);
    for (const mutation of [
      { amountMinor: 50001 },
      { currency: "USD" },
      { status: "PENDING" as const },
      { payableType: "LINK" },
      { paymentMethod: "CARD" },
      { id: "another" },
      { chargeId: "another" },
    ])
      expect(paymentMatches(charge, event, { ...tx, ...mutation })).toBe(false);
    expect(paymentMatches({ ...charge, status: "draft" }, event, tx)).toBe(
      false,
    );
  });
  it("only credits the pey account the charge was sent to", () => {
    const sent = { ...charge, bankAccountId: "bank" };
    expect(paymentMatches(sent, event, tx)).toBe(true);
    expect(paymentMatches(sent, { ...event, bankAccountId: "otra" }, tx)).toBe(
      false,
    );
    expect(paymentMatches(sent, { ...event, bankAccountId: "" }, tx)).toBe(
      false,
    );
    // Cobros guardados antes de este campo: regla anterior.
    expect(
      paymentMatches(charge, { ...event, bankAccountId: "otra" }, tx),
    ).toBe(true);
  });
  it("recovers an uncertain create only with both correlations", () => {
    const { transactionId: _, ...unknown } = charge;
    expect(paymentMatches({ ...unknown, status: "unknown" }, event, tx)).toBe(
      false,
    );
    expect(
      paymentMatches(
        { ...unknown, status: "unknown" },
        { ...event, chargeId: charge.id },
        { ...tx, chargeId: charge.id },
      ),
    ).toBe(true);
  });
  it("QR sin metadata de vuelta: acredita solo con el IDC guardado y la consulta PAID", () => {
    // QR recién creado: sin transactionId (llega con el pago) y con el IDC
    // que pey devolvió al crearlo.
    const { transactionId: _, ...base } = charge;
    const qr: Charge = { ...base, payMethod: "qr", codiId: "35a13c183a" };
    // Webhook firmado y consulta sin `externalMetadata.chargeId`.
    const signed: PaymentEvent = { ...event, codiQrId: "35a13c183a" };
    const lookup: PaymentTransaction = { ...tx, payableType: "API_CODI_QR" };
    expect(paymentMatches(qr, signed, lookup)).toBe(true);
    expect(paymentMatches({ ...qr, status: "expired" }, signed, lookup)).toBe(
      true,
    );
    // Todo lo demás sigue exigiéndose.
    for (const [c, e, t] of [
      [qr, { ...signed, codiQrId: "otroqr1234" }, lookup],
      [qr, { ...signed, codiQrId: undefined }, lookup],
      [{ ...qr, codiId: undefined }, signed, lookup],
      [{ ...qr, payMethod: "push" }, signed, lookup],
      [qr, signed, { ...lookup, payableType: "API_CODI_PN" }],
      [qr, signed, { ...lookup, status: "PENDING" }],
      [qr, signed, { ...lookup, amountMinor: 50001 }],
      [qr, { ...signed, amountMinor: 50001 }, lookup],
      [qr, signed, { ...lookup, id: "another" }],
      [qr, signed, { ...lookup, chargeId: "another" }],
      [qr, { ...signed, chargeId: "another" }, lookup],
      [qr, signed, { ...lookup, currency: "USD" }],
      [{ ...qr, approvedAt: undefined }, signed, lookup],
      [{ ...qr, status: "cancelled" }, signed, lookup],
    ] as [Charge, PaymentEvent, PaymentTransaction][])
      expect(paymentMatches(c, e, t)).toBe(false);
    // Un push sin respuesta de creación sigue necesitando ambas correlaciones.
    expect(
      paymentMatches(
        { ...base, status: "unknown", codiId: "35a13c183a" },
        signed,
        tx,
      ),
    ).toBe(false);
  });
  it("does not query or settle without an event", async () => {
    const s = store({ nextEvent: vi.fn(async () => null) });
    const gateway = { create: vi.fn(), get: vi.fn() };
    await reconcilePayment(s, gateway, now);
    expect(gateway.get).not.toHaveBeenCalled();
    expect(s.settle).not.toHaveBeenCalled();
  });
  it("puts discrepancies in review and temporary lookup failures in retry", async () => {
    const s = store();
    const gateway = {
      create: vi.fn(),
      get: vi.fn(async () => ({ ...tx, amountMinor: 1 })),
    };
    await reconcilePayment(s, gateway, now);
    expect(s.eventResult).toHaveBeenCalledWith(event.id, "review", now);
    expect(s.settle).not.toHaveBeenCalled();
    gateway.get.mockRejectedValueOnce(new Error());
    await reconcilePayment(s, gateway, now);
    expect(s.eventResult).toHaveBeenCalledWith(event.id, "retry", now);
  });
  it("suppresses reminder if paid after claim or patient opted out", async () => {
    const s = store({
      nextEvent: vi.fn(async () => null),
      reminders: vi.fn(async () => [charge]),
      claimReminder: vi.fn(async () => true),
      get: vi.fn(async () => ({ ...charge, status: "verified" as const })),
      patients: vi.fn(async () => [charge.patient]),
      finishReminder: vi.fn(),
    });
    const remind = vi.fn();
    const d = {
      store: s,
      gateway: { create: vi.fn(), get: vi.fn() },
      now: () => now,
      hasOperator: () => true,
      notify: vi.fn(),
      remind,
      simulated: true,
    };
    await runPaymentMaintenance(d);
    expect(remind).not.toHaveBeenCalled();
    s.get = vi.fn(async () => charge);
    s.patients = vi.fn(async () => [{ ...charge.patient, consent: false }]);
    await runPaymentMaintenance(d);
    expect(remind).not.toHaveBeenCalled();
  });
});
describe("WhatsApp operations", () => {
  it("parses explicit consent, exact cents, bounded batches and timezone", () => {
    expect(parseOperation("Paciente Ana | 5512345678 | sí")).toMatchObject({
      kind: "patient",
      consent: true,
    });
    expect(
      parseOperation("Cobrar Ana | 1.01 | 2026-12-09T10:00-06:00 | Consulta"),
    ).toMatchObject({ kind: "drafts", entries: [{ amountMinor: 101 }] });
    expect(
      parseOperation("Cobrar Ana | 1.001 | 2026-12-09T10:00 | Consulta"),
    ).toEqual({ kind: "help" });
    // ADR 0014: "todo" se limita al plan vigente de la operadora, nunca a cobros sueltos.
    expect(parseOperation("Aprobar todo")).toEqual({
      kind: "approvePlan",
      items: "all",
    });
    const day = (n: number) =>
      `Cobrar ${Array.from(
        { length: n },
        (_, i) =>
          `Paciente ${i} | 550 | 2026-12-09T${String(8 + (i % 10)).padStart(2, "0")}:00-06:00 | Consulta`,
      ).join("; ")}`;
    expect(parseOperation(day(12))).toMatchObject({ kind: "drafts" });
    expect(parseOperation(day(MAX_DRAFTS))).toMatchObject({ kind: "drafts" });
    expect(parseOperation(day(MAX_DRAFTS + 1))).toEqual({ kind: "help" });
  });
  it("revocation blocks approval and an uncertain send cannot repeat", async () => {
    const s = store({
      get: vi.fn(async () => charge),
      patients: vi.fn(async () => [charge.patient]),
      approve: vi
        .fn()
        .mockResolvedValueOnce({ ...charge, status: "sending" })
        .mockResolvedValue(null),
      creationResult: vi.fn(),
    });
    const create = vi.fn().mockRejectedValue(new Error());
    const d = {
      operation: { kind: "approve" as const, ids: [charge.id] },
      task: {
        id: "task",
        operatorId: "op",
        command: "operacion" as const,
        grantId: "grant",
      },
      store: s,
      gateway: { create, get: vi.fn() },
      allowed: vi.fn(async () => false),
      now: () => now,
      simulated: true,
    };
    await executeOperation(d);
    expect(s.approve).not.toHaveBeenCalled();
    d.allowed.mockResolvedValue(true);
    await executeOperation(d);
    await executeOperation(d);
    expect(create).toHaveBeenCalledTimes(1);
    expect(s.creationResult).toHaveBeenCalledWith(
      charge.id,
      { status: "unknown" },
      now,
    );
  });
  it("does not create partial drafts for ambiguous patients", async () => {
    const s = store({
      patients: vi.fn(async () => [charge.patient, charge.patient]),
      draft: vi.fn(),
    });
    await executeOperation({
      operation: {
        kind: "drafts",
        entries: [
          {
            query: "Test",
            amountMinor: 1,
            appointmentAt: now.toISOString(),
            concept: "Consulta",
          },
        ],
      },
      task: {
        id: "task",
        operatorId: "op",
        command: "operacion",
        grantId: "grant",
      },
      store: s,
      gateway: { create: vi.fn(), get: vi.fn() },
      allowed: async () => true,
      now: () => now,
      simulated: true,
    });
    expect(s.draft).not.toHaveBeenCalled();
  });
});
