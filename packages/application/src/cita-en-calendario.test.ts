import type { PaymentEvent, PaymentTransaction } from "@encorto/domain";
import { describe, expect, it, vi } from "vitest";
import {
  type CalendarEvent,
  type CalendarPlacement,
  type Charge,
  calendarConfirmedText,
  handlePatientMessage,
  type PatientFlowDeps,
  type PatientInput,
  type PaymentStore,
  placeMovedEvent,
  reconcilePayment,
  syncConfirmedEvents,
} from "./index.js";
import { memoryPayments } from "./testing/memory.js";

// D37: la cita confirmada (pagada o con «Sí, confirmo») llega una sola vez al
// calendario conectado. Reloj falso; datos inventados.

const HOUR = 3_600_000;
const MIN = 60_000;
/** La cita: hoy a las 23:40 en la Ciudad de México. */
const AT = "2026-12-15T23:40-06:00";
const AT_MS = Date.parse(AT);
const PAID_AT = AT_MS - 11 * MIN;
const NEXT = AT_MS - 10 * MIN;
const PHONE = "5512345678";
const patient = {
  alias: "Mario Gómez",
  phone: PHONE,
  consent: true,
  reminders: true,
};
const ID = "bbbbbbbbbbbbbbbb";
const SIBLING = "aaaaaaaaaaaaaaaa";

const charge = (id: string, over: Partial<Charge> = {}): Charge => ({
  id,
  operatorId: "op",
  patient,
  amountMinor: 3000,
  depositMinor: 3000,
  totalMinor: 15000,
  concept: "Consulta",
  appointmentAt: AT,
  createdAt: new Date(AT_MS - 3 * HOUR).toISOString(),
  draftExpiresAt: new Date(AT_MS).toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: {
    step: "offer",
    updatedAt: new Date(AT_MS - 3 * HOUR).toISOString(),
  },
  ...over,
});

/** QR aceptado por pey, esperando el pago del anticipo. */
const qrCharge = (over: Partial<Charge> = {}) =>
  charge(ID, {
    status: "pending",
    payMethod: "qr",
    codiId: "qr-idc",
    approvedAt: new Date(PAID_AT - 2 * MIN).toISOString(),
    expiresAt: new Date(PAID_AT + 8 * MIN).toISOString(),
    flow: { step: "waiting", updatedAt: new Date(PAID_AT - MIN).toISOString() },
    ...over,
  });

const paidCharge = (over: Partial<Charge> = {}) =>
  qrCharge({
    status: "verified",
    transactionId: "tx-qr",
    verifiedAt: new Date(PAID_AT).toISOString(),
    flow: { step: "paid", updatedAt: new Date(PAID_AT).toISOString() },
    ...over,
  });

/** Modo solo asistencia (BANK_ROUTING=required sin CLABE activa). */
const attendanceCharge = (id = ID) =>
  charge(id, {
    flow: {
      step: "offer",
      attendanceOnly: true,
      updatedAt: new Date(AT_MS - 3 * HOUR).toISOString(),
    },
  });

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

/** Cobros en memoria más el evento firmado y `settle` (como Mongo). */
function setup(
  charges: Charge[],
  place: (e: CalendarEvent) => Promise<CalendarPlacement> = async () => ({
    status: "created",
    id: "evt12345",
  }),
  connected = true,
) {
  let now = NEXT;
  const memory = memoryPayments([patient], charges);
  let pending: PaymentEvent | null = event;
  const store: PaymentStore = Object.assign(Object.create(memory), {
    async nextEvent() {
      const e = pending;
      pending = null;
      return e;
    },
    async findEventCharge(e: PaymentEvent) {
      return memory.charges.find((c) => c.codiId === e.codiQrId) ?? null;
    },
    async settle(c: Charge, e: PaymentEvent, at: Date) {
      const row = memory.charges.find((x) => x.id === c.id);
      if (!row || !["pending", "sending"].includes(row.status)) return false;
      Object.assign(row, {
        status: "verified",
        transactionId: e.transactionId,
        verifiedAt: at.toISOString(),
      });
      return true;
    },
    async eventResult() {},
  });
  const placed: CalendarEvent[] = [];
  const calendar = {
    connected: vi.fn(async () => connected),
    place: vi.fn(async (e: CalendarEvent) => {
      placed.push(e);
      return place(e);
    }),
  };
  const logs: string[] = [];
  const said: { operatorId: string; text: string }[] = [];
  const announce = vi.fn(async (c: Charge, tag: "pagada" | "confirmada") => {
    said.push({
      operatorId: c.operatorId,
      text: calendarConfirmedText(c, tag),
    });
  });
  const sync = () =>
    syncConfirmedEvents({
      store,
      calendar,
      now: () => new Date(now),
      log: (_k, line) => logs.push(line),
      announce,
    });
  const deps = {
    store,
    gateway: {
      create: vi.fn(async () => ({ status: "unknown" })),
      get: vi.fn(async () => tx),
    },
    send: {
      send: vi.fn(async () => {}),
      sendImage: vi.fn(async () => {}),
      sendTemplate: vi.fn(async () => true),
      hasTemplate: () => false,
    },
    now: () => new Date(now),
    simulated: false,
    clinic: async () => "Consultorio Ejemplo",
    window: { lastInbound: async () => new Date(NEXT - HOUR) },
  } as unknown as PatientFlowDeps;
  let n = 0;
  const msg = (input: PatientInput) => ({
    id: `m${++n}`,
    businessId: "biz",
    phone: PHONE,
    input,
    receivedAt: new Date(now).toISOString(),
  });
  return {
    store,
    memory,
    calendar,
    placed,
    logs,
    said,
    announce,
    sync,
    deps,
    msg,
    at: (ms: number) => {
      now = ms;
    },
    get: (id: string) => memory.charges.find((c) => c.id === id) as Charge,
  };
}

describe("D37 · la cita confirmada llega al calendario", () => {
  it("anticipo pagado: un evento con «(pagada)» y su id guardado", async () => {
    const s = setup([qrCharge()]);
    s.at(PAID_AT);
    await reconcilePayment(s.store, s.deps.gateway, new Date(PAID_AT));
    s.at(NEXT);
    expect(await s.sync()).toBe(1);
    expect(s.placed).toEqual([
      {
        title: "✅ Mario Gómez · Consulta (pagada)",
        start: AT,
        end: new Date(AT_MS + HOUR).toISOString(),
      },
    ]);
    expect(s.get(ID).calendar).toMatchObject({
      state: "created",
      eventId: "evt12345",
      tag: "pagada",
      appointmentAt: AT,
      attempts: 1,
    });
    // La Agenda lo dice una vez: qué la confirmó y cuándo es.
    expect(s.said).toEqual([
      {
        operatorId: "op",
        text: "📅 La Agenda: el pago de Mario Gómez confirmó su cita del mar 15 de dic, 23:40. Ya está en tu calendario.",
      },
    ]);
    // Otro ciclo no crea otro.
    expect(await s.sync()).toBe(0);
    expect(s.calendar.place).toHaveBeenCalledTimes(1);
    expect(s.announce).toHaveBeenCalledTimes(1);
  });

  it("solo asistencia: «Sí, confirmo» crea un evento con «(confirmada)»", async () => {
    const s = setup([attendanceCharge()]);
    await handlePatientMessage(
      s.deps,
      s.msg({ kind: "button", id: "pac_vengo" }),
    );
    expect(s.get(ID).flow).toMatchObject({ step: "closed", confirmed: "yes" });
    expect(await s.sync()).toBe(1);
    expect(s.placed.map((e) => e.title)).toEqual([
      "✅ Mario Gómez · Consulta (confirmada)",
    ]);
    expect(s.get(ID).calendar).toMatchObject({
      state: "created",
      tag: "confirmada",
    });
    expect(s.said.map((m) => m.text)).toEqual([
      "📅 La Agenda: Mario Gómez confirmó su cita del mar 15 de dic, 23:40. Ya está en tu calendario.",
    ]);
  });

  it("si el aviso en el chat falla, el evento queda creado y no se repite", async () => {
    const s = setup([paidCharge()]);
    s.at(NEXT);
    s.announce.mockRejectedValueOnce(new Error("chat caído"));
    expect(await s.sync()).toBe(1);
    expect(s.get(ID).calendar).toMatchObject({ state: "created" });
    expect(await s.sync()).toBe(0);
    expect(s.announce).toHaveBeenCalledTimes(1);
  });

  it("pagó y luego dijo «Sí, confirmo»: sigue siendo un solo evento", async () => {
    const s = setup([paidCharge()]);
    expect(await s.sync()).toBe(1);
    // Recordatorio de asistencia contestado.
    s.get(ID).flow = {
      step: "remind",
      reminded: true,
      updatedAt: new Date(NEXT).toISOString(),
    };
    await handlePatientMessage(
      s.deps,
      s.msg({ kind: "button", id: "pac_vengo" }),
    );
    expect(s.get(ID).flow?.confirmed).toBe("yes");
    s.at(NEXT + 30 * MIN);
    expect(await s.sync()).toBe(0);
    expect(s.calendar.place).toHaveBeenCalledTimes(1);
  });

  it("si Google falla, el pago queda y el evento no se marca como creado", async () => {
    const s = setup([qrCharge()], async () => ({ status: "failed" }));
    s.at(PAID_AT);
    expect(
      await reconcilePayment(s.store, s.deps.gateway, new Date(PAID_AT)),
    ).toBe(true);
    s.at(NEXT);
    expect(await s.sync()).toBe(0);
    const after = s.get(ID);
    expect(after.status).toBe("verified");
    expect(after.calendar).toMatchObject({ state: "failed", attempts: 1 });
    expect(after.calendar?.eventId).toBeUndefined();
    // Log sin datos personales.
    expect(s.logs.join(" ")).not.toMatch(/Mario|5512345678|bbbb/);
    // Antes de 10 min no reintenta; después sí.
    expect(await s.sync()).toBe(0);
    expect(s.calendar.place).toHaveBeenCalledTimes(1);
    s.at(NEXT + 11 * MIN);
    await s.sync();
    expect(s.calendar.place).toHaveBeenCalledTimes(2);
    expect(s.get(ID).calendar).toMatchObject({ state: "failed", attempts: 2 });
  });

  it("si Google lanza, la sincronización no lanza", async () => {
    const s = setup([paidCharge()], async () => {
      throw new Error("boom");
    });
    await expect(s.sync()).resolves.toBe(0);
    expect(s.get(ID).calendar?.state).toBe("failed");
  });

  it("sin calendario conectado: ni reclamo ni llamada", async () => {
    const s = setup([paidCharge()], undefined, false);
    expect(await s.sync()).toBe(0);
    expect(s.calendar.place).not.toHaveBeenCalled();
    expect(s.get(ID).calendar).toBeUndefined();
  });

  it("el gemelo cancelado al pagar (D36) no crea evento", async () => {
    const s = setup([charge(SIBLING), qrCharge()]);
    s.at(PAID_AT);
    await reconcilePayment(s.store, s.deps.gateway, new Date(PAID_AT));
    expect(s.get(SIBLING).status).toBe("cancelled");
    s.at(NEXT);
    expect(await s.sync()).toBe(1);
    expect(s.get(SIBLING).calendar).toBeUndefined();
    expect(s.calendar.place).toHaveBeenCalledTimes(1);
  });

  it("dos cobros confirmados de la misma cita: un solo evento", async () => {
    const one = attendanceCharge(SIBLING);
    const two = attendanceCharge(ID);
    for (const c of [one, two])
      c.flow = {
        step: "closed",
        confirmed: "yes",
        attendanceOnly: true,
        updatedAt: new Date(NEXT - HOUR).toISOString(),
      };
    const s = setup([one, two]);
    expect(await s.sync()).toBe(1);
    expect(s.calendar.place).toHaveBeenCalledTimes(1);
    const states = [s.get(SIBLING), s.get(ID)].map((c) => c.calendar?.state);
    expect(states.sort()).toEqual(["created", "skipped"]);
  });

  it("no agenda citas sin confirmar ni las de hace más de 24 h", async () => {
    const old = paidCharge({
      appointmentAt: new Date(NEXT - 25 * HOUR).toISOString(),
      verifiedAt: new Date(NEXT - 26 * HOUR).toISOString(),
    });
    const s = setup([old, charge(SIBLING)]);
    expect(await s.sync()).toBe(0);
    expect(s.calendar.place).not.toHaveBeenCalled();
  });

  it("mover una cita con evento: crea el de la hora nueva una vez y la confirmación no crea otro", async () => {
    const s = setup([paidCharge()]);
    await s.sync();
    const at = "2026-12-16T10:00-06:00";
    const row = s.get(ID);
    row.appointmentAt = at;
    const createEvent = vi.fn(async () => "");
    const move = () =>
      placeMovedEvent(
        {
          store: s.store,
          calendar: { place: s.calendar.place, createEvent },
          now: () => new Date(NEXT),
        },
        structuredClone(s.get(ID)),
        at,
      );
    expect(await move()).toContain("Agendé");
    expect(s.get(ID).calendar).toMatchObject({
      state: "created",
      appointmentAt: at,
      attempts: 1,
    });
    expect(s.placed.at(-1)?.title).toBe("✅ Mario Gómez · Consulta (pagada)");
    // Repetir el mismo cambio no duplica; el ciclo tampoco.
    expect(await move()).toContain("ya está en tu calendario");
    expect(await s.sync()).toBe(0);
    expect(s.calendar.place).toHaveBeenCalledTimes(2);
    expect(createEvent).not.toHaveBeenCalled();
  });
});
