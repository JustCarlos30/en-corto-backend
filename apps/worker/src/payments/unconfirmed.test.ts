import {
  type Account,
  type AccountSettings,
  type Charge,
  memoryAssistantStore,
  memoryChatHistory,
  memoryEventOutbox,
  memoryPayments,
  type PatientMessage,
  type PatientSender,
} from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { createPaymentFlows } from "./flows.js";
import type { PaymentPorts } from "./ports.js";

// D30 en el worker: el ciclo de mantenimiento avisa de la cita sin confirmar
// (chat del equipo + `patient.alert`) y las respuestas de ella no pasan por
// el modelo. Datos inventados.

const AT = "2026-12-15T17:00-06:00";
const AT_MS = Date.parse(AT);
const patient = {
  alias: "Valeria Ruiz",
  phone: "5500003030",
  consent: true,
  reminders: true,
};
const charge: Charge = {
  id: "abcdef0123456789",
  operatorId: "op-1",
  patient,
  amountMinor: 55000,
  concept: "Consulta",
  appointmentAt: AT,
  createdAt: new Date(AT_MS - 5 * 3_600_000).toISOString(),
  draftExpiresAt: new Date(AT_MS - 4 * 3_600_000).toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: { step: "offer", updatedAt: "" },
};

function setup(settings: AccountSettings, at: number) {
  const store = memoryPayments([patient], [structuredClone(charge)]);
  // Lo que `maintain` lee y memoryPayments no implementa: nada pendiente.
  Object.assign(store, {
    nextEvent: async () => null,
    expiring: async () => [],
    notification: async () => null,
    pendingNotification: async () => null,
    reminders: async () => [],
    movingFlows: async () => [],
    receipts: async () => [],
  });
  const sent: PatientMessage[] = [];
  const send: PatientSender = {
    send: vi.fn(async (_phone, m) => {
      sent.push(m);
    }),
    sendImage: vi.fn(async () => {}),
    sendTemplate: vi.fn(async () => false),
    hasTemplate: vi.fn(() => false),
  };
  const account: Account = {
    operatorId: "op-1",
    phone: "",
    status: "activa",
    settings,
    createdAt: "",
  };
  const outbox = memoryEventOutbox();
  const chat = memoryChatHistory();
  const assistant = memoryAssistantStore();
  const flows = createPaymentFlows({
    store,
    gateway: { create: vi.fn(), get: vi.fn(async () => null) },
    simulated: false,
    reminderTemplate: "",
    llm: undefined,
    sendReminder: async () => false,
    now: () => new Date(at),
    hasOperator: () => true,
    assistant,
    events: { outbox, businessId: "biz-1" },
    patientWindow: { lastInbound: async () => new Date(at - 60_000) },
    patients: { send, clinic: async () => "Consultorio Dra. López" },
    alertAccounts: {
      get: async () => account,
      claimUnconfirmedOffer: async () => false,
    },
    chat,
  } as unknown as PaymentPorts);
  return { flows, store, sent, outbox, chat, assistant };
}

describe("cita sin confirmar en el worker (D30)", () => {
  it("el mantenimiento avisa una vez: chat del equipo, alerta y un recordatorio", async () => {
    const s = setup({ unconfirmedAlertHours: 2 }, AT_MS - 2 * 3_600_000);
    await s.flows.maintain();
    await s.flows.maintain();
    expect(s.sent).toHaveLength(1);
    expect(s.chat.messages).toEqual([
      expect.objectContaining({
        businessId: "biz-1",
        operatorId: "op-1",
        role: "asistente",
        channel: "app",
        text: expect.stringContaining(
          "Valeria Ruiz no ha confirmado su cita de hoy a las 17:00",
        ),
      }),
    ]);
    expect(s.outbox.events.map((e) => [e.type, e.data])).toEqual([
      [
        "patient.alert",
        {
          chargeId: "abcdef0123456789",
          kind: "appointment_unconfirmed",
          alias: "Valeria Ruiz",
          appointmentAt: AT,
        },
      ],
      [
        "chat.message",
        { messageId: "000000000001", role: "asistente", push: false },
      ],
    ]);
  });

  it("«recuérdale» del chat arma el plan sin modelo", async () => {
    const s = setup({ unconfirmedAlertHours: 2 }, AT_MS - 2 * 3_600_000);
    await s.flows.maintain();
    const reply = await s.flows.operation(
      {
        id: "t-1",
        operatorId: "op-1",
        command: "operacion",
        grantId: null,
        operation: { kind: "proposal", text: "Recuérdale" },
      },
      async () => true,
    );
    expect(reply).toContain("le reenvío a Valeria Ruiz la invitación");
    expect(s.assistant.plans[0]?.steps).toEqual([
      expect.objectContaining({ kind: "remind", id: "abcdef0123456789" }),
    ]);
  });
});
