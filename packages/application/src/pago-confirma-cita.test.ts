import type { PaymentEvent, PaymentTransaction } from "@encorto/domain";
import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type Charge,
  claimsPaid,
  deliverUnconfirmedAlerts,
  handlePatientMessage,
  PAID_CLAIM_TEXT,
  type PatientFlowDeps,
  type PatientInput,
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
      create: vi.fn(async () => ({ status: "unknown" })),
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

  it("pagó 25 h antes (poco antes del recordatorio): no se le pregunta y queda confirmada", async () => {
    const TOMORROW = "2026-12-16T10:00-06:00";
    const recent = paidCharge({
      appointmentAt: TOMORROW,
      verifiedAt: new Date(Date.parse(TOMORROW) - 25 * HOUR).toISOString(),
    });
    const s = setup([recent]);
    s.at(Date.parse(TOMORROW) - 24 * HOUR);
    await s.cycle();
    expect(s.templates).toEqual([]);
    expect(s.get("bbbbbbbbbbbbbbbb").flow).toMatchObject({
      reminded: true,
      confirmed: "yes",
    });
  });

  it("pagó 37 h antes: el recordatorio del día anterior sí sale", async () => {
    const TOMORROW = "2026-12-16T10:00-06:00";
    const early = paidCharge({
      appointmentAt: TOMORROW,
      verifiedAt: new Date(Date.parse(TOMORROW) - 37 * HOUR).toISOString(),
    });
    const s = setup([early]);
    s.at(Date.parse(TOMORROW) - 20 * HOUR);
    await s.cycle();
    expect(s.templates.map((t) => t.name)).toEqual(["recordatorio"]);
    expect(s.get("bbbbbbbbbbbbbbbb").flow?.confirmed).toBeUndefined();
  });
});

describe("D36 · «ya pagué» o una imagen del cliente", () => {
  let n = 0;
  const msg = (input: PatientInput) => ({
    id: `m${++n}`,
    businessId: "biz",
    phone: PHONE,
    input,
    receivedAt: new Date(NEXT).toISOString(),
  });
  const IMAGE: PatientInput = { kind: "media" };

  it("reconoce «ya pagué» escrito de varias formas, sin confundir otras frases", () => {
    for (const t of [
      "ya pagué",
      "Ya pague mira",
      "ya te pagué!!",
      "Listo, pagado",
      "ya hice el pago",
      "ya está pagado",
      "YA LE PAGUÉ",
      "ya transferí",
    ])
      expect(claimsPaid(t), t).toBe(true);
    for (const t of ["¿cómo pago?", "pago mañana", "hola", "5512345678"])
      expect(claimsPaid(t), t).toBe(false);
  });

  it("imagen con el cobro QR en espera: una respuesta y el cobro no cambia", async () => {
    const s = setup([qrCharge()]);
    const before = structuredClone(s.get("bbbbbbbbbbbbbbbb"));
    expect(await handlePatientMessage(s.deps, msg(IMAGE))).toBe(true);
    expect(s.sent).toEqual([{ text: PAID_CLAIM_TEXT }]);
    const after = s.get("bbbbbbbbbbbbbbbb");
    expect(after.status).toBe(before.status);
    expect(after.flow?.step).toBe("waiting");
    expect(after.verifiedAt).toBeUndefined();
    expect(after.flow?.paidClaimAt).toBe(new Date(NEXT).toISOString());
    expect(s.deps.gateway.get).not.toHaveBeenCalled();
  });

  it("«ya pagué» en el paso de monto: una respuesta con los botones del paso, sin avanzar", async () => {
    const s = setup([
      charge(SIBLING, {
        flow: { step: "amount", updatedAt: new Date(QR_AT).toISOString() },
      }),
    ]);
    await handlePatientMessage(
      s.deps,
      msg({ kind: "text", text: "Ya pague mira" }),
    );
    expect(s.sent).toEqual([
      {
        text: `${PAID_CLAIM_TEXT} Si aún no te llega el cobro, elige cómo pagar.`,
        buttons: [
          { id: "pac_anticipo", title: "Anticipo $30.00" },
          { id: "pac_total", title: "Total $500.00" },
        ],
      },
    ]);
    expect(s.get(SIBLING)).toMatchObject({
      status: "offered",
      flow: { step: "amount" },
    });
  });

  it("una ráfaga de imágenes recibe una sola respuesta; a los 10 min otra", async () => {
    const s = setup([qrCharge()]);
    for (let i = 0; i < 6; i++)
      await handlePatientMessage(
        s.deps,
        msg(i % 2 ? IMAGE : { kind: "text", text: "ya pagué" }),
      );
    expect(s.sent).toHaveLength(1);
    s.at(NEXT + 10 * MIN);
    await handlePatientMessage(s.deps, msg(IMAGE));
    expect(s.sent).toHaveLength(2);
    expect(s.get("bbbbbbbbbbbbbbbb").status).toBe("pending");
  });

  it("texto que responde al paso no cambia (10 dígitos en «otro celular»)", async () => {
    const s = setup([
      charge(SIBLING, {
        amountMinor: 3000,
        flow: {
          step: "other_phone",
          updatedAt: new Date(QR_AT).toISOString(),
        },
      }),
    ]);
    await handlePatientMessage(
      s.deps,
      msg({ kind: "text", text: "ya pagué, es el 5587654321" }),
    );
    // Siguió el flujo normal: pasó a esperar el cobro con ese celular.
    expect(s.get(SIBLING).flow?.step).toBe("waiting");
    expect(s.get(SIBLING).payPhone).toBe("5587654321");
    expect(s.get(SIBLING).flow?.paidClaimAt).toBeUndefined();
    expect(s.sent.map((m) => m.text)).not.toContain(PAID_CLAIM_TEXT);
  });

  it("sin cobro por pagar: una imagen no tiene respuesta y el texto sigue como antes", async () => {
    const s = setup([paidCharge()]);
    await handlePatientMessage(s.deps, msg(IMAGE));
    expect(s.sent).toEqual([]);
    await handlePatientMessage(s.deps, msg({ kind: "text", text: "ya pagué" }));
    // Lo de siempre en `paid`: su cita está apartada.
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]?.text).toContain("está apartada ✅");
    expect(s.get("bbbbbbbbbbbbbbbb").flow?.paidClaimAt).toBeUndefined();
  });
});
