import { describe, expect, it, vi } from "vitest";
import {
  buildPlanSteps,
  type Charge,
  type ChatTask,
  deliverPendingOffers,
  executeOperation,
  handlePatientMessage,
  memoryAssistantStore,
  memoryPayments,
  offerToPatient,
  type PatientSender,
  type PatientWindow,
  type PlanStep,
  runPlanSteps,
} from "./index.js";

// D24: la secuencia que pasó en producción. La invitación no sale por la
// ventana cerrada, la profesional reintenta, el cliente escribe, pide
// «Recuérdale» y quiere cancelar el cobro duplicado.

const NOW = new Date("2026-12-15T15:00:00.000Z"); // 9:00 en CDMX
const AT = "2026-12-15T17:00:00-06:00"; // hoy a las 17:00
const PHONE = "5512345678";
const task: ChatTask = {
  id: "t-1",
  operatorId: "op-1",
  command: "operacion",
  grantId: null,
};
const sofia = { alias: "Sofía", phone: PHONE, consent: true, reminders: true };

const closed: PatientWindow = { lastInbound: async () => null };
const open: PatientWindow = {
  lastInbound: async () => new Date(NOW.getTime() - 60_000),
};

function sender() {
  const sent: { phone: string; text: string }[] = [];
  const send: PatientSender = {
    send: vi.fn(async (phone, m) => {
      sent.push({ phone, text: m.text });
    }),
    sendImage: vi.fn(async () => {}),
    hasTemplate: vi.fn(() => false),
    sendTemplate: vi.fn(async () => false),
  };
  return { send, sent };
}

function world(charges: Charge[] = []) {
  const store = memoryPayments([sofia], charges);
  const s = sender();
  let window = closed;
  const flow = {
    store,
    gateway: { create: vi.fn(), get: vi.fn(async () => null) },
    send: s.send,
    now: () => NOW,
    simulated: false,
    clinic: async () => "Estudio Luna",
    get window() {
      return window;
    },
  };
  const offer = (c: Charge) => offerToPatient(flow, c);
  const run = (steps: PlanStep[], id = task.id) =>
    runPlanSteps(
      {
        task: { ...task, id },
        store,
        assistant: memoryAssistantStore(),
        gateway: flow.gateway,
        allowed: async () => true,
        now: () => NOW,
        simulated: false,
        offer,
      },
      steps,
    );
  const plan = (lines: string[], id = task.id) =>
    buildPlanSteps(
      {
        task: { ...task, id },
        store,
        allowed: async () => true,
        now: () => NOW,
        origin: "text",
        calendar: false,
      },
      lines,
    );
  return {
    store,
    flow,
    sent: s.sent,
    run,
    plan,
    openWindow: () => {
      window = open;
    },
    live: () => store.charges.filter((c) => c.status !== "cancelled"),
  };
}

const COBRAR = `Cobrar ${PHONE} | 500.00 | ${AT} | Clase`;

describe("D24 · la secuencia de producción", () => {
  it("ventana cerrada → reintento → «Hola» → recordar: un solo cobro y una sola invitación", async () => {
    const w = world();
    // 1. Plan aprobado: la invitación no sale, pero queda pendiente.
    const first = await w.plan([COBRAR]);
    expect(first.steps.map((s) => s.kind)).toEqual(["charge"]);
    const [r1] = await w.run(first.steps);
    expect(r1?.result).toBe(
      "⚠️ No le pude escribir a *Sofía*: no te ha escrito en las últimas 24 horas y la plantilla aún no está aprobada. La invitación queda lista: le llegará en cuanto te escriba por WhatsApp. Pídele que te mande un mensaje al WhatsApp del negocio.",
    );
    expect(w.live()).toHaveLength(1);
    expect(w.live()[0]).toMatchObject({
      status: "offered",
      flow: { step: "offer", offerPending: true },
    });
    expect(w.sent).toHaveLength(0);

    // 2. «¿Podemos volver a intentarlo?»: el mismo Cobrar no crea otro.
    const retry = await w.plan([COBRAR], "t-2");
    expect(retry.steps).toHaveLength(1);
    expect(retry.steps[0]).toMatchObject({ kind: "remind" });
    expect(retry.steps[0]?.summary).toContain("no se crea otro");
    const [r2] = await w.run(retry.steps, "t-2");
    expect(r2?.state).toBe("failed");
    expect(r2?.result).toContain("La invitación queda lista");
    expect(w.store.charges).toHaveLength(1);

    // 3. El cliente escribe «Hola»: el flujo le contesta con la invitación
    // (abre la ventana) y la marca se quita.
    w.openWindow();
    expect(
      await handlePatientMessage(w.flow, {
        id: "m-1",
        businessId: "biz",
        phone: PHONE,
        input: { kind: "text", text: "Hola" },
        receivedAt: NOW.toISOString(),
      }),
    ).toBe(true);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]?.text).toContain("¿Confirmas tu cita en Estudio Luna");
    expect(w.store.charges[0]?.flow?.offerPending).toBeUndefined();
    // El mantenimiento no la manda otra vez.
    expect(await deliverPendingOffers(w.flow)).toBe(0);
    expect(w.sent).toHaveLength(1);

    // 4. «Recuérdale»: con la ventana abierta, la reenvía ya.
    const [r4] = await w.run(
      [
        {
          n: 1,
          kind: "remind",
          id: w.store.charges[0]?.id ?? "",
          at: new Date(NOW.getTime() + 300_000).toISOString(),
          summary: "",
        },
      ],
      "t-4",
    );
    expect(r4).toMatchObject({ state: "done" });
    expect(r4?.result).toContain("📨 Le reenvié a *Sofía* la invitación");
    expect(w.sent).toHaveLength(2);
  });

  it("solo con la hora registrada (ventana abierta): el worker manda la invitación pendiente una vez", async () => {
    const w = world();
    await w.run((await w.plan([COBRAR])).steps);
    expect(await deliverPendingOffers(w.flow)).toBe(0); // ventana cerrada
    expect(w.sent).toHaveLength(0);
    w.openWindow();
    expect(await deliverPendingOffers(w.flow)).toBe(1);
    expect(await deliverPendingOffers(w.flow)).toBe(0);
    expect(w.sent).toHaveLength(1);
    expect(w.store.charges[0]).toMatchObject({
      status: "offered",
      flow: { step: "offer" },
    });
    expect(w.store.charges[0]?.flow?.offerPending).toBeUndefined();
  });

  it("dos borradores de la misma cita (planes viejos): al aprobar el segundo no se crea otro cobro", async () => {
    const w = world();
    const a = await w.plan([COBRAR], "t-a");
    const b = await w.plan([COBRAR], "t-b"); // preparado antes de aprobar a
    expect(b.steps.map((s) => s.kind)).toEqual(["charge"]);
    await w.run(a.steps, "t-a");
    const [rb] = await w.run(b.steps, "t-b");
    expect(rb?.result).toContain("*Sofía* ya tiene un cobro para su cita del");
    expect(rb?.result).toContain("no creé otro");
    expect(w.live()).toHaveLength(1);
    expect(w.store.charges.map((c) => c.status).sort()).toEqual([
      "cancelled",
      "offered",
    ]);
  });

  it("un cobro pendiente de pago: el reintento propone recordar el pago, no otro cobro", async () => {
    const w = world([
      {
        id: "a000000000000001",
        operatorId: "op-1",
        patient: sofia,
        amountMinor: 50000,
        concept: "Clase",
        appointmentAt: "2026-12-15T23:00:00.000Z", // misma hora, otra zona
        createdAt: NOW.toISOString(),
        draftExpiresAt: NOW.toISOString(),
        status: "pending",
        attendance: "scheduled",
      },
    ]);
    const retry = await w.plan([COBRAR]);
    expect(retry.steps).toEqual([
      expect.objectContaining({ kind: "remind", id: "a000000000000001" }),
    ]);
  });

  it("varias invitaciones pendientes: en orden de cita, una por cobro, y el duplicado idéntico solo una vez", async () => {
    const base = {
      operatorId: "op-1",
      patient: sofia,
      amountMinor: 50000,
      concept: "Clase",
      createdAt: NOW.toISOString(),
      draftExpiresAt: NOW.toISOString(),
      status: "offered" as const,
      attendance: "scheduled" as const,
    };
    const pending = {
      step: "offer" as const,
      updatedAt: NOW.toISOString(),
      offerPending: true,
    };
    const w = world([
      {
        ...base,
        id: "b1",
        appointmentAt: "2026-12-16T10:00:00-06:00",
        flow: { ...pending },
      },
      { ...base, id: "b2", appointmentAt: AT, flow: { ...pending } },
      { ...base, id: "b3", appointmentAt: AT, flow: { ...pending } },
      // Cita que ya pasó: no se manda.
      {
        ...base,
        id: "b4",
        appointmentAt: "2026-12-15T08:00:00-06:00",
        flow: { ...pending },
      },
    ]);
    w.openWindow();
    expect(await deliverPendingOffers(w.flow)).toBe(2);
    expect(w.sent.map((m) => m.text.includes("17:00"))).toEqual([true, false]);
    expect(
      w.store.charges.filter((c) => c.flow?.offerPending).map((c) => c.id),
    ).toEqual(["b4"]);
  });

  it("sin permiso (BAJA): no se manda nada y no queda pendiente", async () => {
    const w = world();
    await w.run((await w.plan([COBRAR])).steps);
    await w.store.optOut(PHONE, NOW);
    w.openWindow();
    expect(await deliverPendingOffers(w.flow)).toBe(0);
    expect(w.sent).toHaveLength(0);
    expect(w.store.charges[0]?.flow?.offerPending).toBeUndefined();
  });
});

describe("D24 · cancelar por chat", () => {
  it("«quita el cobro duplicado»: paso Cancelar, se aprueba, cierra el flujo sin invitación pendiente", async () => {
    const w = world();
    await w.run((await w.plan([COBRAR])).steps);
    const id = w.store.charges[0]?.id ?? "";
    const draft = await w.plan([`Cancelar ${id}`], "t-c");
    expect(draft.steps).toEqual([
      expect.objectContaining({ kind: "cancel", chargeId: id }),
    ]);
    expect(draft.steps[0]?.summary).toContain("Cancelar el cobro de *Sofía*");
    const [r] = await w.run(draft.steps, "t-c");
    expect(r).toMatchObject({ state: "done" });
    expect(r?.result).toBe(
      "Cancelé el cobro de *Sofía*. Ya no le llegará la invitación y su conversación queda cerrada.",
    );
    expect(w.store.charges[0]).toMatchObject({
      status: "cancelled",
      flow: { step: "closed" },
    });
    expect(w.store.charges[0]?.flow?.offerPending).toBeUndefined();
    w.openWindow();
    expect(await deliverPendingOffers(w.flow)).toBe(0);
    expect(w.sent).toHaveLength(0);
  });

  it("un cobro pagado no se cancela: ni al proponer ni al ejecutar", async () => {
    const paid: Charge = {
      id: "c000000000000001",
      operatorId: "op-1",
      patient: sofia,
      amountMinor: 50000,
      concept: "Clase",
      appointmentAt: AT,
      createdAt: NOW.toISOString(),
      draftExpiresAt: NOW.toISOString(),
      status: "verified",
      attendance: "scheduled",
    };
    const w = world([paid]);
    const draft = await w.plan([`Cancelar ${paid.id}`]);
    expect(draft.steps).toHaveLength(0);
    expect(draft.rejected).toEqual([
      { index: 0, reason: "Ese cobro ya se pagó; no se puede cancelar" },
    ]);
    const reply = await executeOperation({
      operation: { kind: "cancel", ids: [paid.id] },
      task,
      store: w.store,
      gateway: w.flow.gateway,
      allowed: async () => true,
      now: () => NOW,
      simulated: false,
    });
    expect(reply).toBe(
      "⚠️ *Sofía*: Ese cobro ya se pagó; no se puede cancelar.",
    );
    expect(w.store.charges[0]?.status).toBe("verified");
  });

  it("con un cobro CoDi ya en pey, lo dice sin fingir que desapareció", async () => {
    const w = world([
      {
        id: "c000000000000002",
        operatorId: "op-1",
        patient: sofia,
        amountMinor: 50000,
        concept: "Clase",
        appointmentAt: AT,
        createdAt: NOW.toISOString(),
        draftExpiresAt: NOW.toISOString(),
        status: "pending",
        attendance: "scheduled",
        transactionId: "tx-1",
      },
    ]);
    const reply = await executeOperation({
      operation: { kind: "cancel", ids: ["c000000000000002"] },
      task,
      store: w.store,
      gateway: w.flow.gateway,
      allowed: async () => true,
      now: () => NOW,
      simulated: false,
    });
    expect(reply).toContain("no la puedo retirar de ahí");
    expect(reply).toContain("no se le cobra otra vez");
    expect(w.store.charges[0]?.status).toBe("cancelled");
  });
});
