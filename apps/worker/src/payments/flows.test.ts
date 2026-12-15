import {
  type Charge,
  type FlowChange,
  memoryAssistantStore,
  memoryEventOutbox,
  type PatientSender,
  type PaymentStore,
} from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { createPaymentFlows } from "./flows.js";
import type { PaymentPorts } from "./ports.js";

// Reagendar desde el flujo de cita con OPERATOR_WHATSAPP=pointer y full.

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

function setup(pointer: boolean) {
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
  };
  const assistant = memoryAssistantStore();
  const outbox = memoryEventOutbox();
  const notify = vi.fn(async () => {});
  const flows = createPaymentFlows({
    store,
    gateway: { create: vi.fn(), get: vi.fn(async () => null) },
    simulated: false,
    now: () => now,
    notify,
    hasOperator: () => true,
    assistant,
    events: { outbox, businessId: "biz-1" },
    patients: { send, clinic: async () => "Consultorio" },
    ...(pointer ? { pointer: true } : {}),
  } as unknown as PaymentPorts);
  const message = {
    id: "m1",
    businessId: "biz-1",
    phone: charge.patient.phone,
    input: { kind: "button" as const, id: "pac_slot_0" },
    receivedAt: now.toISOString(),
  };
  return { flows, assistant, outbox, notify, sent, message };
}

describe("«Mover cita» que pide un paciente", () => {
  it("pointer: plan en la app, aviso patient.alert y ningún «Sí» por WhatsApp", async () => {
    const s = setup(true);
    await s.flows.patient(s.message);
    const [plan] = s.assistant.plans;
    expect(plan).toMatchObject({ source: "patient", operatorId: "op-1" });
    expect(s.notify).not.toHaveBeenCalled();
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
      text: expect.stringContaining("Le pedí al consultorio"),
    });
  });

  it("full: además le pide su «Sí» por WhatsApp, como antes", async () => {
    const s = setup(false);
    await s.flows.patient(s.message);
    expect(s.notify).toHaveBeenCalledWith(
      "op-1",
      charge.id,
      expect.stringContaining("Responde *Sí* o *No*"),
    );
    expect(s.outbox.events.map((e) => e.type)).toEqual([
      "plan.created",
      "patient.alert",
    ]);
  });
});
