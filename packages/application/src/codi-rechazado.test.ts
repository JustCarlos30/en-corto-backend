import { describe, expect, it, vi } from "vitest";
import {
  PATIENT_BUTTONS as B,
  type Charge,
  type CreationResult,
  handlePatientMessage,
  MAX_CODI_RETRIES,
  type PatientFlowDeps,
  type PatientMessage,
} from "./index.js";
import { memoryPayments } from "./testing/memory.js";

// D33: pey rechaza el push (HTTP 400 CREATE_CODI_PN_ERROR: el celular no tiene
// CoDi). El cliente puede seguir con QR u otro celular en el MISMO cobro, sin
// pasar del tope de reintentos. Reloj fijo; datos inventados.

const NOW = new Date("2026-12-15T18:00:00Z");
const PHONE = "5512345678";
const OTHER = "5587654321";
const patient = {
  alias: "Valeria Ruiz",
  phone: PHONE,
  consent: true,
  reminders: true,
};

function setup(results: CreationResult[]) {
  const charge: Charge = {
    id: "abcdef0123456789",
    operatorId: "op",
    patient,
    amountMinor: 55000,
    concept: "Consulta",
    appointmentAt: "2026-12-18T17:00-06:00",
    createdAt: NOW.toISOString(),
    draftExpiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(),
    status: "offered",
    attendance: "scheduled",
    flow: { step: "phone", updatedAt: NOW.toISOString() },
  };
  const store = memoryPayments([patient], [charge]);
  const sent: PatientMessage[] = [];
  const alerts: string[] = [];
  const pushedTo: string[] = [];
  const gateway = {
    create: vi.fn(async (c: Charge): Promise<CreationResult> => {
      pushedTo.push(c.patient.phone);
      return results.shift() ?? { status: "rejected" };
    }),
    createQr: vi.fn(async () => ({
      status: "accepted" as const,
      qrId: "qr1abcdef",
      image: "iVBORw0KGgo=",
    })),
    get: vi.fn(async () => null),
  };
  const d: PatientFlowDeps = {
    store,
    gateway,
    send: {
      send: vi.fn(async (_phone: string, m: PatientMessage) => {
        sent.push(m);
      }),
      sendImage: vi.fn(async () => {}),
      sendTemplate: vi.fn(async () => false),
      hasTemplate: () => false,
    },
    now: () => NOW,
    simulated: false,
    clinic: async () => "Consultorio Dra. López",
    window: { lastInbound: async () => new Date(NOW.getTime() - 60_000) },
    alert: vi.fn(async (_c: Charge, kind: string) => {
      alerts.push(kind);
    }),
  };
  let n = 0;
  const say = (
    input: { kind: "button"; id: string } | { kind: "text"; text: string },
  ) =>
    handlePatientMessage(d, {
      id: `m-${++n}`,
      businessId: "b",
      phone: PHONE,
      input,
      receivedAt: NOW.toISOString(),
    });
  return {
    store,
    gateway,
    sent,
    alerts,
    pushedTo,
    tap: (id: string) => say({ kind: "button", id }),
    write: (text: string) => say({ kind: "text", text }),
    charge: () => store.charges[0] as Charge,
  };
}

const rejected: CreationResult = {
  status: "rejected",
  reason: "CREATE_CODI_PN_ERROR",
};

describe("D33: push rechazado → QR u otro celular en el mismo cobro", () => {
  it("ofrece QR u otro número, avisa a la profesional y el QR sale en el mismo cobro", async () => {
    const s = setup([rejected]);
    await s.tap(B.telSi);
    const last = s.sent.at(-1);
    expect(last?.text).toContain("55 •••• 5678");
    expect(last?.text).toContain("No se te cobró nada");
    expect(last?.text).not.toContain("te contactará");
    expect(last?.buttons?.map((b) => b.id)).toEqual([B.qr, B.telOtro]);
    expect(s.alerts).toEqual(["payment_failed"]);
    expect(s.charge()).toMatchObject({
      status: "offered",
      flow: { step: "method", codi: { retries: 1 } },
    });
    expect(s.charge().transactionId).toBeUndefined();

    await s.tap(B.qr);
    expect(s.gateway.createQr).toHaveBeenCalledTimes(1);
    expect(s.store.charges).toHaveLength(1);
    expect(s.charge()).toMatchObject({
      id: "abcdef0123456789",
      status: "pending",
      payMethod: "qr",
      codiId: "qr1abcdef",
    });
  });

  it("«Usar otro número» manda el push al celular nuevo", async () => {
    const s = setup([
      rejected,
      { status: "accepted", transactionId: "tx-2", codiId: "codi-2" },
    ]);
    await s.tap(B.telSi);
    await s.tap(B.telOtro);
    expect(s.charge().flow?.step).toBe("other_phone");
    await s.write(OTHER);
    expect(s.pushedTo).toEqual([PHONE, OTHER]);
    expect(s.charge()).toMatchObject({
      status: "pending",
      payPhone: OTHER,
      transactionId: "tx-2",
    });
    expect(s.store.charges).toHaveLength(1);
    expect(s.sent.at(-1)?.text).toContain("Te mandé tu cobro CoDi");
  });

  it("respeta el tope: tras rechazos repetidos ya no se reabre y el consultorio lo contacta", async () => {
    const s = setup([rejected, rejected, rejected]);
    await s.tap(B.telSi);
    for (let i = 1; i < MAX_CODI_RETRIES + 1; i++) {
      await s.tap(B.telOtro);
      await s.write(OTHER);
    }
    expect(s.gateway.create).toHaveBeenCalledTimes(MAX_CODI_RETRIES + 1);
    expect(s.charge()).toMatchObject({
      status: "rejected",
      flow: { step: "waiting", codi: { retries: MAX_CODI_RETRIES } },
    });
    expect(s.sent.at(-1)?.text).toBe(
      "No pude mandarte el cobro. Consultorio Dra. López te contactará.",
    );
    expect(s.alerts).toEqual(
      Array(MAX_CODI_RETRIES + 1).fill("payment_failed"),
    );
    // Otro toque ya no crea nada.
    await s.tap(B.qr);
    expect(s.gateway.createQr).not.toHaveBeenCalled();
  });

  it("un resultado desconocido (pudo llegar a pey) no se reabre", async () => {
    const s = setup([{ status: "unknown" }]);
    await s.tap(B.telSi);
    expect(s.charge().status).toBe("unknown");
    expect(await s.store.reopenRejectedCodi?.(s.charge().id, NOW)).toBeNull();
  });
});
