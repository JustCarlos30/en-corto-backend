import type { PaymentEvent, PaymentTransaction } from "@encorto/domain";
import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type Charge,
  deliverUnconfirmedAlerts,
  type PatientFlowDeps,
  type PatientMessage,
  type PaymentStore,
  reconcilePayment,
  sendConfirmation,
  type UnconfirmedAlertDeps,
} from "./index.js";
import { memoryPayments } from "./testing/memory.js";

// D36: pagar confirma la cita. Caso de producción: el cliente pagó con QR el
// anticipo de su cita de hoy a las 23:40 y un minuto después le llegó
// «…sigue sin confirmar. ¿Confirmas tu asistencia?». Reloj falso; datos
// inventados.

const HOUR = 3_600_000;
const MIN = 60_000;
/** La cita: hoy a las 23:40 en la Ciudad de México. */
const AT = "2026-12-15T23:40-06:00";
const AT_MS = Date.parse(AT);
/** 23:28: eligió «Código QR». */
const QR_AT = AT_MS - 12 * MIN;
/** 23:29: pagó. */
const PAID_AT = AT_MS - 11 * MIN;
/** 23:30: el siguiente ciclo del worker. */
const NEXT = AT_MS - 10 * MIN;
const PHONE = "5512345678";
const patient = {
  alias: "Mario Gómez",
  phone: PHONE,
  consent: true,
  reminders: true,
};

const charge = (id: string, over: Partial<Charge> = {}): Charge => ({
  id,
  operatorId: "op",
  patient,
  amountMinor: 3000,
  depositMinor: 3000,
  totalMinor: 50000,
  concept: "Consulta",
  appointmentAt: AT,
  createdAt: new Date(AT_MS - 3 * HOUR).toISOString(),
  draftExpiresAt: new Date(AT_MS).toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: {
    step: "offer",
    updatedAt: new Date(AT_MS - 3 * HOUR).toISOString(),
    offeredAt: new Date(AT_MS - 3 * HOUR).toISOString(),
  },
  ...over,
});

/** El cobro que pagó: QR aceptado por pey, esperando el pago. */
const qrCharge = (over: Partial<Charge> = {}) =>
  charge("bbbbbbbbbbbbbbbb", {
    status: "pending",
    payMethod: "qr",
    codiId: "qr-idc",
    approvedAt: new Date(QR_AT).toISOString(),
    expiresAt: new Date(QR_AT + 10 * MIN).toISOString(),
    flow: { step: "waiting", updatedAt: new Date(QR_AT).toISOString() },
    ...over,
  });

/** Ya conciliado (como lo deja `settle`). */
const paidCharge = (over: Partial<Charge> = {}) =>
  qrCharge({
    status: "verified",
    transactionId: "tx-qr",
    verifiedAt: new Date(PAID_AT).toISOString(),
    flow: { step: "paid", updatedAt: new Date(PAID_AT).toISOString() },
    ...over,
  });

/** El gemelo sin pagar de la misma cita (otro plan de la misma cita). */
const SIBLING = "aaaaaaaaaaaaaaaa";

const event: PaymentEvent = {
  id: "event",
  transactionId: "tx-qr",
  amountMinor: 3000,
  apiKeyId: "api",
  bankAccountId: "bank",
  datePaid: PAID_AT / 1000,
  codiQrId: "qr-idc",
};
const tx: PaymentTransaction = {
  id: "tx-qr",
  amountMinor: 3000,
  status: "PAID",
  currency: "MXN",
  payableType: "API_CODI_QR",
  paymentMethod: "CODI",
};

/**
 * Cobros en memoria más lo que la memoria no trae: el evento firmado, la
 * conciliación (como `settle` de Mongo) y el reclamo del recordatorio.
 */
function paymentStore(charges: Charge[]) {
  const memory = memoryPayments([patient], charges);
  let pending: PaymentEvent | null = event;
  const results: string[] = [];
  const store: PaymentStore = Object.assign(Object.create(memory), {
    async nextEvent() {
      const e = pending;
      pending = null;
      return e;
    },
    async findEventCharge(e: PaymentEvent) {
      return (
        memory.charges.find(
          (c) => c.transactionId === e.transactionId || c.codiId === e.codiQrId,
        ) ?? null
      );
    },
    async settle(c: Charge, e: PaymentEvent, now: Date) {
      const row = memory.charges.find((x) => x.id === c.id);
      if (
        !row ||
        !["sending", "pending", "unknown", "expired"].includes(row.status)
      )
        return false;
      Object.assign(row, {
        status: "verified",
        transactionId: e.transactionId,
        verifiedAt: now.toISOString(),
      });
      return true;
    },
    async eventResult(_id: string, status: string) {
      results.push(status);
    },
    async claimConfirmation(id: string, now: Date) {
      const row = memory.charges.find((x) => x.id === id);
      if (!row?.flow || row.status !== "verified" || row.flow.reminded)
        return false;
      row.flow = {
        ...row.flow,
        reminded: true,
        step: "remind",
        updatedAt: now.toISOString(),
      };
      return true;
    },
  });
  return { store, memory, results };
}

function setup(charges: Charge[], o: { hours?: 0 | 1 | 2 | 3 } = {}) {
  let now = NEXT;
  const { store, memory, results } = paymentStore(charges);
  const account: Account = {
    operatorId: "op",
    phone: "",
    status: "activa",
    settings: { unconfirmedAlertHours: o.hours ?? 2 },
    createdAt: "",
  };
  const sent: PatientMessage[] = [];
  const templates: { name: string; params: string[]; buttons: string[] }[] = [];
  const said: string[] = [];
  const notified: string[] = [];
  const deps: UnconfirmedAlertDeps & PatientFlowDeps = {
    store,
    gateway: {
      create: vi.fn(),
      get: vi.fn(async () => tx),
    } as unknown as PatientFlowDeps["gateway"],
    send: {
      send: vi.fn(async (_phone: string, m: PatientMessage) => {
        sent.push(m);
      }),
      sendImage: vi.fn(async () => {}),
      sendTemplate: vi.fn(
        async (
          _p: string,
          name: string,
          params: string[],
          buttons: string[],
        ) => {
          templates.push({ name, params, buttons });
          return true;
        },
      ),
      hasTemplate: (name) =>
        name === "recordatorioHoy" || name === "recordatorio",
    },
    now: () => new Date(now),
    simulated: false,
    clinic: async () => "Consultorio Dental Ejemplo",
    // El cliente escribió hace 3 h (antes de su invitación): ventana abierta.
    window: { lastInbound: async () => new Date(AT_MS - 4 * HOUR) },
    accounts: {
      get: async () => structuredClone(account),
      claimUnconfirmedOffer: async () => false,
    },
    say: async (_op, text) => {
      said.push(text);
    },
    notify: async (c) => {
      notified.push(c.id);
    },
  };
  /** Un ciclo de mantenimiento del worker, en el orden de `flows.ts`. */
  const cycle = async () => {
    const alerts = await deliverUnconfirmedAlerts(deps);
    for (const c of await store.confirmations(deps.now()))
      await sendConfirmation(deps, c);
    return alerts;
  };
  return {
    store,
    memory,
    results,
    deps,
    sent,
    templates,
    said,
    notified,
    cycle,
    at: (ms: number) => {
      now = ms;
    },
    get: (id: string) => memory.charges.find((c) => c.id === id) as Charge,
  };
}

describe("D36 · pagar confirma la cita", () => {
  it("caso de producción: pagó el QR y no le llega «sigue sin confirmar»", async () => {
    const s = setup([charge(SIBLING), qrCharge()]);
    // 23:29: llega el webhook firmado y pey dice PAID.
    s.at(PAID_AT);
    expect(
      await reconcilePayment(s.store, s.deps.gateway, new Date(PAID_AT)),
    ).toBe(true);
    expect(s.results).toEqual(["done"]);
    expect(s.get("bbbbbbbbbbbbbbbb").status).toBe("verified");
    // El gemelo sin pagar de la misma cita se cancela al pagar.
    expect(s.get(SIBLING)).toMatchObject({
      status: "cancelled",
      attendance: "cancelled",
      flow: { step: "closed" },
    });
    // 23:30: siguiente ciclo. Ni aviso de cita sin confirmar ni recordatorio
    // de asistencia del cobro pagado.
    s.at(NEXT);
    expect(await s.cycle()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    expect(s.templates).toEqual([]);
    expect(s.sent).toEqual([]);
    expect(s.said).toEqual([]);
    expect(s.notified).toEqual([]);
    // Queda confirmada por el pago sin cambiar el paso (sigue en `waiting`:
    // el comprobante no se pierde) y no vuelve a salir en otros ciclos.
    expect(s.get("bbbbbbbbbbbbbbbb").flow).toMatchObject({
      step: "waiting",
      reminded: true,
      confirmed: "yes",
    });
    s.at(NEXT + 5 * MIN);
    await s.cycle();
    expect(s.templates).toEqual([]);
    expect(s.sent).toEqual([]);
  });

  it("red de seguridad: el gemelo que sobrevivió al pago llega a la hora del aviso", async () => {
    // El pago se concilió sin cancelar el gemelo (p. ej. antes de D36).
    const s = setup([charge(SIBLING), paidCharge()]);
    expect(await s.cycle()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    expect(s.templates).toEqual([]);
    expect(s.sent).toEqual([]);
    expect(s.said).toEqual([]);
    expect(s.notified).toEqual([]);
    expect(s.get(SIBLING)).toMatchObject({
      status: "cancelled",
      flow: { step: "closed" },
    });
    expect(s.get(SIBLING).flow?.unconfirmed).toBeUndefined();
    expect(s.get("bbbbbbbbbbbbbbbb").status).toBe("verified");
  });

  it("la misma cita escrita con otra zona cuenta como la misma", async () => {
    const s = setup([
      charge(SIBLING, { appointmentAt: new Date(AT_MS).toISOString() }),
      paidCharge(),
    ]);
    expect(await s.cycle()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    expect(s.get(SIBLING).status).toBe("cancelled");
  });

  it("ya confirmó la asistencia en otro cobro de la cita: no se avisa ni se cancela", async () => {
    const confirmed = charge("cccccccccccccccc", {
      amountMinor: 0,
      flow: {
        step: "closed",
        confirmed: "yes",
        attendanceOnly: true,
        updatedAt: new Date(NEXT - HOUR).toISOString(),
      },
    });
    const s = setup([charge(SIBLING), confirmed]);
    expect(await s.cycle()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    expect(s.sent).toEqual([]);
    expect(s.templates).toEqual([]);
    expect(s.said).toEqual([]);
    expect(s.notified).toEqual([]);
    expect(s.get(SIBLING).status).toBe("offered");
  });

  it("nunca cancela un gemelo ya enviado a CoDi, enviándose o con transacción", async () => {
    const inCodi = charge("dddddddddddddddd", {
      status: "pending",
      codiId: "otro-qr",
      approvedAt: new Date(QR_AT).toISOString(),
      flow: { step: "waiting", updatedAt: new Date(QR_AT).toISOString() },
    });
    const sending = charge("eeeeeeeeeeeeeeee", {
      status: "sending",
      approvedAt: new Date(QR_AT).toISOString(),
      flow: { step: "waiting", updatedAt: new Date(QR_AT).toISOString() },
    });
    const withTx = charge("ffffffffffffffff", { transactionId: "tx-otro" });
    const s = setup([inCodi, sending, withTx, qrCharge()]);
    s.at(PAID_AT);
    await reconcilePayment(s.store, s.deps.gateway, new Date(PAID_AT));
    expect(s.get("bbbbbbbbbbbbbbbb").status).toBe("verified");
    expect(s.get("dddddddddddddddd").status).toBe("pending");
    expect(s.get("eeeeeeeeeeeeeeee").status).toBe("sending");
    expect(s.get("ffffffffffffffff").status).toBe("offered");
  });

  it("otra cita del mismo cliente se sigue recordando como siempre", async () => {
    const OTHER = "2026-12-15T23:55-06:00";
    const other = charge(SIBLING, { appointmentAt: OTHER });
    const s = setup([other, qrCharge()]);
    s.at(PAID_AT);
    await reconcilePayment(s.store, s.deps.gateway, new Date(PAID_AT));
    // El pago de las 23:40 no cancela la cita de las 23:55.
    expect(s.get(SIBLING).status).toBe("offered");
    s.at(NEXT);
    expect(await s.cycle()).toEqual({ offers: 0, alerts: 1, reminders: 1 });
    expect(s.templates).toEqual([
      {
        name: "recordatorioHoy",
        params: ["Mario", "Consultorio Dental Ejemplo", "23:55"],
        buttons: ["pac_pagar", "pac_cambiar"],
      },
    ]);
    expect(s.notified).toEqual([SIBLING]);
    expect(s.get(SIBLING).flow?.unconfirmed).toMatchObject({
      appointmentAt: OTHER,
      client: "template",
    });
  });

  it("un solo cobro sin pagar sigue igual (D30 y D35)", async () => {
    // Invitación de hace 3 h: aviso y un recordatorio, una sola vez.
    const s = setup([charge(SIBLING)]);
    expect(await s.cycle()).toEqual({ offers: 0, alerts: 1, reminders: 1 });
    expect(s.templates).toEqual([
      {
        name: "recordatorioHoy",
        params: ["Mario", "Consultorio Dental Ejemplo", "23:40"],
        buttons: ["pac_pagar", "pac_cambiar"],
      },
    ]);
    expect(s.notified).toEqual([SIBLING]);
    expect(s.said).toHaveLength(1);
    expect(s.get(SIBLING).status).toBe("offered");
    s.at(NEXT + MIN);
    expect(await s.cycle()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    // D35: invitación de hace 10 min: nada todavía, sin reclamo.
    const fresh = setup([
      charge(SIBLING, {
        flow: {
          step: "offer",
          updatedAt: new Date(NEXT - 10 * MIN).toISOString(),
          offeredAt: new Date(NEXT - 10 * MIN).toISOString(),
        },
      }),
    ]);
    expect(await fresh.cycle()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    expect(fresh.get(SIBLING).flow?.unconfirmed).toBeUndefined();
  });

  it("pagó días antes: el recordatorio del día anterior sale como siempre (D25)", async () => {
    const TOMORROW = "2026-12-16T10:00-06:00";
    const early = paidCharge({
      appointmentAt: TOMORROW,
      verifiedAt: new Date(Date.parse(TOMORROW) - 3 * 24 * HOUR).toISOString(),
    });
    const s = setup([early]);
    s.at(Date.parse(TOMORROW) - 20 * HOUR);
    await s.cycle();
    expect(s.templates).toEqual([
      {
        name: "recordatorio",
        params: ["Mario", "Consultorio Dental Ejemplo", "10:00"],
        buttons: ["pac_vengo", "pac_cambiar"],
      },
    ]);
    expect(s.get("bbbbbbbbbbbbbbbb").flow).toMatchObject({
      step: "remind",
      reminded: true,
    });
    expect(s.get("bbbbbbbbbbbbbbbb").flow?.confirmed).toBeUndefined();
  });
});
