import { describe, expect, it, vi } from "vitest";
import {
  approveAppPlan,
  type Charge,
  deliverPendingOffers,
  memoryAssistantStore,
  memoryPayments,
  type PatientSender,
  proposeAppPlan,
  replacedPlanChain,
  runQueuedPlan,
} from "./index.js";

// D32: la secuencia de producción. Tres mensajes seguidos corrigen la misma
// cita del mismo paciente; los tres planes se aprueban. Solo debe quedar viva
// la última cita y solo esa invitación debe salir. Reloj fijo; datos
// inventados.

const T0 = Date.parse("2026-12-15T18:00:00.000Z"); // 12:00 en CDMX
const MIN = 60_000;
const MAMA = "5511112222";
const ANA = {
  alias: "Ana López",
  phone: "5512345678",
  consent: true,
  reminders: true,
};
const MANANA_8 = "2026-12-16T08:00:00-06:00";
const MANANA_20 = "2026-12-16T20:00:00-06:00";
const HOY_21 = "2026-12-15T21:00:00-06:00";

function world() {
  let now = T0;
  const assistant = memoryAssistantStore();
  const store = memoryPayments([ANA]);
  const gateway = { create: vi.fn(), get: vi.fn(async () => null) };
  let n = 0;
  /** Propone (como la app o el asistente), la operadora aprueba y el worker ejecuta. */
  const approveAndRun = async (steps: string[], at: number) => {
    now = T0 + at;
    const created = await proposeAppPlan({
      assistant,
      store,
      businessId: "biz-1",
      operatorId: "op-1",
      steps,
      calendar: false,
      now: () => new Date(now),
      id: () => `plan${++n}`.padEnd(16, "0"),
    });
    if (created.kind !== "created") throw new Error(JSON.stringify(created));
    const approved = await approveAppPlan({
      assistant,
      operatorId: "op-1",
      now: new Date(now),
      planId: created.plan.id,
      selection: "all",
    });
    expect(approved.kind).toBe("ok");
    await runQueuedPlan({
      store,
      assistant,
      gateway,
      now: () => new Date(now),
      simulated: false,
      hasOperator: () => true,
      // Ventana cerrada y sin plantilla: la invitación queda pendiente (D24).
      offer: async () => ({ reason: "no te ha escrito en 24 h" }),
    });
    const plan = await assistant.getPlan(created.plan.id);
    if (!plan) throw new Error();
    return plan;
  };
  const live = () => store.charges.filter((c) => c.status !== "cancelled");
  return {
    assistant,
    store,
    gateway,
    approveAndRun,
    live,
    setNow: (at: number) => {
      now = T0 + at;
    },
    now: () => new Date(now),
  };
}

const cobrar = (at: string, phone = MAMA) =>
  `Cobrar ${phone} | 0.01 | ${at} | Consulta`;

describe("D32 · corregir la cita no deja cobros vivos del plan corregido", () => {
  it("los tres mensajes de producción: queda una sola cita y sale una sola invitación", async () => {
    const w = world();
    // 1. «Crea una cita a las 8 para mamá…»: alta + cobro mañana 08:00.
    const a = await w.approveAndRun(
      [`Paciente Mamá | ${MAMA} | si`, cobrar(MANANA_8)],
      0,
    );
    expect(a.results.map((r) => r.n)).toEqual([1, 2]);
    expect(a.results[1]?.chargeId).toBeDefined();
    expect(w.live()).toHaveLength(1);

    // 2. «Es para las 8 p.m.»: reemplaza al plan A.
    const b = await w.approveAndRun(
      [`Paciente Mamá | ${MAMA} | si`, cobrar(MANANA_20)],
      MIN,
    );
    expect((await w.assistant.getPlan(a.id))?.supersededAt).toBe(b.createdAt);
    expect(b.results[1]?.result).toContain(
      "Cancelé la cita anterior de Mamá (",
    );
    expect(w.live().map((c) => c.appointmentAt)).toEqual([MANANA_20]);

    // 3. «Hoy a las 9 p.m. y lánzale la confirmación».
    const c = await w.approveAndRun([cobrar(HOY_21)], 2 * MIN);
    expect(c.results[0]?.result).toContain("Cancelé la cita anterior de Mamá");
    expect(w.live().map((x) => x.appointmentAt)).toEqual([HOY_21]);
    expect(w.live()[0]).toMatchObject({
      status: "offered",
      flow: { step: "offer", offerPending: true },
    });
    // Los cancelados ya no tienen invitación pendiente.
    for (const old of w.store.charges.filter((x) => x.status === "cancelled"))
      expect(old.flow?.offerPending).toBeUndefined();

    // 4. El paciente abre la ventana: sale una sola invitación (la de hoy).
    const sent: string[] = [];
    const send: PatientSender = {
      send: vi.fn(async (_p, m) => {
        sent.push(m.text);
      }),
      sendImage: vi.fn(async () => {}),
      hasTemplate: () => false,
      sendTemplate: vi.fn(async () => false),
    };
    const delivered = await deliverPendingOffers({
      store: w.store,
      send,
      now: w.now,
      simulated: false,
      clinic: async () => "Consultorio",
      window: { lastInbound: async () => new Date(w.now().getTime() - MIN) },
    });
    expect(delivered).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("no toca cobros de otro paciente ni cobros ya en CoDi o pagados", async () => {
    const w = world();
    const a = await w.approveAndRun(
      [
        `Paciente Mamá | ${MAMA} | si`,
        cobrar(MANANA_8),
        cobrar(MANANA_8, ANA.phone),
      ],
      0,
    );
    expect(a.results.filter((r) => r.chargeId)).toHaveLength(2);
    await w.approveAndRun([cobrar(HOY_21)], MIN);
    const ana = w.store.charges.filter((c) => c.patient.phone === ANA.phone);
    expect(ana.map((c) => c.status)).toEqual(["offered"]);
  });

  it("un cobro del plan corregido que ya tiene CoDi en pey no se cancela", async () => {
    const w = world();
    await w.approveAndRun(
      [`Paciente Mamá | ${MAMA} | si`, cobrar(MANANA_8)],
      0,
    );
    const first = w.store.charges[0] as Charge;
    // El paciente ya eligió pagar y la solicitud CoDi existe en pey.
    first.status = "pending";
    first.transactionId = "tx-1";
    const c = await w.approveAndRun([cobrar(HOY_21)], MIN);
    expect(c.results[0]?.result).not.toContain("Cancelé");
    expect(w.live()).toHaveLength(2);
  });

  it("un plan viejo (fuera de la conversación) no cuenta como corregido", async () => {
    const w = world();
    await w.approveAndRun(
      [`Paciente Mamá | ${MAMA} | si`, cobrar(MANANA_8)],
      0,
    );
    // Dos horas después pide otra cita para el mismo paciente.
    const later = await w.approveAndRun([cobrar(MANANA_20)], 120 * MIN);
    expect(later.results[0]?.result).not.toContain("Cancelé");
    expect(w.live()).toHaveLength(2);
    expect(
      await replacedPlanChain(w.assistant, "op-1", later.id, w.now()),
    ).toEqual([]);
  });

  it("una invitación cancelada entre la lectura y el envío no sale", async () => {
    const w = world();
    await w.approveAndRun(
      [`Paciente Mamá | ${MAMA} | si`, cobrar(MANANA_8)],
      0,
    );
    const stale = structuredClone(w.store.charges);
    // Lectura vieja: el worker vio la invitación pendiente antes de cancelarla.
    const store = { ...w.store, pendingOffers: async () => stale };
    const [only] = w.store.charges;
    if (!only) throw new Error();
    // Cancelada, pero con la marca puesta otra vez (carrera con el reclamo).
    await w.store.cancel(only.id, "op-1");
    if (only.flow) only.flow.offerPending = true;
    const send: PatientSender = {
      send: vi.fn(async () => {}),
      sendImage: vi.fn(async () => {}),
      hasTemplate: () => false,
      sendTemplate: vi.fn(async () => false),
    };
    expect(
      await deliverPendingOffers({
        store,
        send,
        now: w.now,
        simulated: false,
        clinic: async () => "Consultorio",
        window: { lastInbound: async () => new Date(w.now().getTime() - MIN) },
      }),
    ).toBe(0);
    expect(send.send).not.toHaveBeenCalled();
  });
});
