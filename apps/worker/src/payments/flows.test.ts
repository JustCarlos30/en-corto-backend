import {
  approveAppPlan,
  type Charge,
  type FlowChange,
  memoryAssistantStore,
  memoryEventOutbox,
  memoryPayments,
  type PatientSender,
  type PaymentStore,
  proposeAppPlan,
} from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { createPaymentFlows } from "./flows.js";
import type { PaymentPorts } from "./ports.js";

// Reagendar desde el flujo de cita: se aprueba en la app, nunca por WhatsApp.

const now = new Date("2026-12-10T18:00:00Z");
const SLOT = "2026-12-14T09:00-06:00";
const charge: Charge = {
  id: "abcdef0123456789",
  operatorId: "op-1",
  patient: {
    alias: "Valeria Ruiz",
    phone: "5500001111",
    consent: true,
    reminders: true,
  },
  amountMinor: 55000,
  concept: "Consulta",
  appointmentAt: "2026-12-11T17:00-06:00",
  createdAt: now.toISOString(),
  draftExpiresAt: now.toISOString(),
  status: "verified",
  verifiedAt: now.toISOString(),
  attendance: "scheduled",
  flow: { step: "reschedule", updatedAt: now.toISOString(), slots: [SLOT] },
};

function setup() {
  let current: Charge = structuredClone(charge);
  const store = {
    activeFlow: vi.fn(async () => current),
    patients: vi.fn(async () => [charge.patient]),
    advanceFlow: vi.fn(
      async (_id: string, from: string, change: FlowChange) => {
        if (current.flow?.step !== from) return false;
        current = {
          ...current,
          flow: {
            ...(current.flow ?? { updatedAt: "" }),
            step: change.step,
            updatedAt: now.toISOString(),
          },
        };
        return true;
      },
    ),
  } as unknown as PaymentStore;
  const sent: unknown[] = [];
  const send: PatientSender = {
    send: vi.fn(async (_phone, m) => {
      sent.push(m);
    }),
    sendImage: vi.fn(async () => {}),
    sendTemplate: vi.fn(async () => false),
    hasTemplate: vi.fn(() => false),
  };
  const assistant = memoryAssistantStore();
  const outbox = memoryEventOutbox();
  const flows = createPaymentFlows({
    store,
    gateway: { create: vi.fn(), get: vi.fn(async () => null) },
    simulated: false,
    now: () => now,
    hasOperator: () => true,
    assistant,
    events: { outbox, businessId: "biz-1" },
    patients: { send, clinic: async () => "Consultorio" },
  } as unknown as PaymentPorts);
  const message = {
    id: "m1",
    businessId: "biz-1",
    phone: charge.patient.phone,
    input: { kind: "button" as const, id: "pac_slot_0" },
    receivedAt: now.toISOString(),
  };
  return { flows, assistant, outbox, sent, message };
}

describe("«Mover cita» que pide un paciente", () => {
  it("plan en la app, aviso patient.alert y ningún «Sí» por WhatsApp", async () => {
    const s = setup();
    await s.flows.patient(s.message);
    const [plan] = s.assistant.plans;
    expect(plan).toMatchObject({ source: "patient", operatorId: "op-1" });
    expect(s.outbox.events.map((e) => e.type)).toEqual([
      "plan.created",
      "patient.alert",
    ]);
    expect(s.outbox.events[1]).toMatchObject({
      operatorId: "op-1",
      data: {
        chargeId: charge.id,
        kind: "move_requested",
        planId: plan?.id,
      },
    });
    // Solo ids: nada del paciente en el evento.
    expect(JSON.stringify(s.outbox.events)).not.toContain("5500001111");
    expect(JSON.stringify(s.outbox.events)).not.toContain("Valeria");
    expect(s.sent.at(-1)).toMatchObject({
      text: expect.stringContaining("Le pedí a "),
    });
  });
});

describe("planes de la app: Mensaje y Mover de la operadora (flows.ts)", () => {
  const ana = {
    alias: "Ana López",
    phone: "5512345678",
    consent: true,
    reminders: true,
  };
  const paid: Charge = {
    ...charge,
    patient: ana,
    flow: { step: "paid", updatedAt: now.toISOString(), reminded: true },
  };
  const NEW_AT = "2026-12-17T12:00:00-06:00";

  async function run(o: { window?: boolean; patients?: boolean }) {
    const store = memoryPayments([ana], [structuredClone(paid)]);
    const assistant = memoryAssistantStore();
    const sent: { phone: string; text: string }[] = [];
    const send: PatientSender = {
      send: vi.fn(async (phone, m) => {
        sent.push({ phone, text: m.text });
      }),
      sendImage: vi.fn(async () => {}),
      sendTemplate: vi.fn(async () => true),
      hasTemplate: vi.fn(() => true),
    };
    const flows = createPaymentFlows({
      store,
      gateway: { create: vi.fn(), get: vi.fn(async () => null) },
      simulated: false,
      now: () => now,
      hasOperator: () => true,
      assistant,
      ...(o.patients === false
        ? {}
        : { patients: { send, clinic: async () => "Consultorio" } }),
      ...(o.window === false
        ? {}
        : {
            patientWindow: {
              lastInbound: async (phone: string) =>
                phone === ana.phone ? new Date(now.getTime() - 60_000) : null,
            },
          }),
    } as unknown as PaymentPorts);
    const proposed = await proposeAppPlan({
      assistant,
      store,
      businessId: "biz-1",
      operatorId: "op-1",
      steps: [
        `Mover ${charge.id} | ${NEW_AT}`,
        "Mensaje 5512345678 | Te veo el jueves",
      ],
      calendar: false,
      messages: {
        lastInbound: async () => new Date(now.getTime() - 60_000),
      },
      now: () => now,
    });
    if (proposed.kind !== "created") throw new Error(proposed.message);
    await approveAppPlan({
      assistant,
      operatorId: "op-1",
      now,
      planId: proposed.plan.id,
      selection: "all",
    });
    // Solo interesa el plan en cola; el resto del mantenimiento (cobros,
    // recordatorios) no está en el store de memoria.
    await flows.maintain().catch(() => undefined);
    const plan = await assistant.getPlan(proposed.plan.id);
    return { store, sent, send, plan };
  }

  it("el worker mueve la cita y manda el mensaje como texto libre", async () => {
    const r = await run({});
    expect(r.plan?.results).toEqual([
      expect.objectContaining({ n: 1, state: "done" }),
      {
        n: 2,
        state: "done",
        result: "💬 Le escribí a *Ana López*: «Te veo el jueves»",
      },
    ]);
    expect(r.store.charges[0]).toMatchObject({
      appointmentAt: NEW_AT,
      status: "verified",
      flow: { step: "paid", reminded: false },
    });
    expect(r.sent).toEqual([
      {
        phone: ana.phone,
        text: expect.stringContaining("Se cambió tu cita"),
      },
      { phone: ana.phone, text: "Te veo el jueves" },
    ]);
    expect(r.send.sendTemplate).not.toHaveBeenCalled();
  });

  it("sin ventana ni flujo de cita: la cita se mueve, nada sale y el resultado lo dice", async () => {
    const r = await run({ window: false, patients: false });
    expect(r.store.charges[0]?.appointmentAt).toBe(NEW_AT);
    expect(r.plan?.results).toEqual([
      expect.objectContaining({
        n: 1,
        state: "done",
        result: expect.stringContaining(
          "⚠️ No le avisé a *Ana López*: los mensajes a clientes no están activados en tu negocio.",
        ),
      }),
      {
        n: 2,
        state: "failed",
        result:
          "⚠️ No le escribí a *Ana López*: los mensajes a clientes no están activados en tu negocio.",
      },
    ]);
    expect(r.sent).toEqual([]);
  });
});

describe("Recordar sin plantilla aprobada (flows.ts)", () => {
  const remind = (o: {
    template?: string;
    patients?: boolean;
    window?: boolean;
  }) => {
    const scheduleReminder = vi.fn(async () => true);
    const flows = createPaymentFlows({
      store: {
        scheduleReminder,
        get: vi.fn(async () => ({ id: "a1b2c3d4e5f60718", status: "pending" })),
      } as unknown as PaymentStore,
      gateway: { create: vi.fn(), get: vi.fn(async () => null) },
      simulated: false,
      now: () => now,
      hasOperator: () => true,
      reminderTemplate: o.template ?? "",
      ...(o.patients
        ? {
            patients: {
              send: {
                send: vi.fn(),
                sendImage: vi.fn(),
                sendTemplate: vi.fn(),
                hasTemplate: vi.fn(() => false),
              },
              clinic: async () => "Consultorio",
            },
          }
        : {}),
      ...(o.window ? { patientWindow: { lastInbound: async () => null } } : {}),
    } as unknown as PaymentPorts);
    return {
      scheduleReminder,
      reply: flows.operation(
        {
          id: "t",
          operatorId: "op-1",
          command: "operacion",
          grantId: null,
          operation: {
            kind: "remind",
            id: charge.id,
            at: "2026-12-11T10:00:00-06:00",
          },
        },
        async () => true,
      ),
    };
  };

  it("con mensajes a pacientes: se programa y avisa que saldrá solo dentro de la ventana", async () => {
    const r = remind({ patients: true, window: true });
    expect(await r.reply).toContain(
      "La plantilla de recordatorio aún no está aprobada",
    );
    expect(r.scheduleReminder).toHaveBeenCalledOnce();
  });

  it("sin plantilla ni mensajes a pacientes: no se programa y lo dice", async () => {
    const r = remind({});
    expect(await r.reply).toMatch(/^⚠️ No programé el recordatorio/);
    expect(r.scheduleReminder).not.toHaveBeenCalled();
  });

  it("con plantilla, igual que antes", async () => {
    const r = remind({ template: "recordatorio_v1" });
    expect(await r.reply).toBe(
      "Recordatorio programado. Solo se enviará si el cobro sigue pendiente y hay consentimiento.",
    );
  });
});
