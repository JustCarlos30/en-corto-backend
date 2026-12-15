import { describe, expect, it, vi } from "vitest";
import {
  approveAppPlan,
  buildPlanSteps,
  type Charge,
  type ChatTask,
  chargeNewDraftId,
  executeOperation,
  memoryAssistantStore,
  memoryPayments,
  moveAppointment,
  type PatientSender,
  type PatientWindow,
  type PaymentGateway,
  parseOperation,
  prepareDrafts,
  proposeAppPlan,
  runQueuedPlan,
  sendPatientMessage,
  toAppCharge,
  toAppPlan,
} from "./index.js";

// Pasos estructurados desde formularios: `Mover` (reagendar) y `Mensaje`.
const NOW = new Date("2026-12-14T18:00:00.000Z");
const ID = "abcdef0123456789";
const NEW_AT = "2026-12-17T12:00:00-06:00";
const ana = {
  alias: "Ana López",
  phone: "5512345678",
  consent: true,
  reminders: true,
};
const luis = {
  alias: "Luis Peña",
  phone: "5511112222",
  consent: false,
  reminders: false,
};

const charge = (extra: Partial<Charge> = {}): Charge => ({
  id: ID,
  operatorId: "op-1",
  patient: ana,
  amountMinor: 65000,
  concept: "Consulta",
  appointmentAt: "2026-12-15T10:00:00-06:00",
  createdAt: NOW.toISOString(),
  draftExpiresAt: NOW.toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: { step: "moving", updatedAt: NOW.toISOString() },
  ...extra,
});

/** Cobro sin flujo de cita (p. ej. push directo). */
const withoutFlow = (): Charge => {
  const { flow: _, ...rest } = charge();
  return rest;
};

const gateway: PaymentGateway = {
  create: vi.fn(),
  get: async () => null,
};

/** Último mensaje entrante por teléfono (lo que guarda `patient_inbox`). */
const windowOf = (last: Record<string, Date>): PatientWindow => ({
  lastInbound: async (phone) => last[phone] ?? null,
});
const OPEN = windowOf({
  [ana.phone]: new Date(NOW.getTime() - 3_600_000),
  [luis.phone]: new Date(NOW.getTime() - 3_600_000),
});

function setup(
  o: {
    charges?: Charge[];
    messages?: PatientWindow;
    patients?: (typeof ana)[];
  } = {},
) {
  const assistant = memoryAssistantStore();
  const store = memoryPayments(o.patients ?? [ana, luis], o.charges ?? []);
  let n = 0;
  const propose = (steps: string[]) =>
    proposeAppPlan({
      assistant,
      store,
      businessId: "biz-1",
      operatorId: "op-1",
      steps,
      calendar: false,
      ...(o.messages ? { messages: o.messages } : {}),
      now: () => NOW,
      id: () => `plan${++n}`.padEnd(16, "0"),
    });
  return { assistant, store, propose };
}

const reason = async (
  result: Awaited<ReturnType<ReturnType<typeof setup>["propose"]>>,
) => (result.kind === "invalid" ? result.message : `created`);

describe("parseOperation: Mover y Mensaje", () => {
  it("Mover <id> | ISO con zona", () => {
    expect(parseOperation(`Mover ${ID} | ${NEW_AT}`)).toEqual({
      kind: "move",
      id: ID,
      at: NEW_AT,
    });
    expect(parseOperation(`mover ${ID}|2026-12-17T18:00:00Z`)).toEqual({
      kind: "move",
      id: ID,
      at: "2026-12-17T18:00:00Z",
    });
    for (const bad of [
      `Mover ${ID}`,
      `Mover ${ID} | 2026-12-17T12:00:00`, // sin zona
      `Mover ${ID} | mañana`,
      `Mover ${ID.toUpperCase()} | ${NEW_AT}`,
      `Mover abc | ${NEW_AT}`,
      `Mover ${ID} | ${NEW_AT} | otra`,
    ])
      expect(parseOperation(bad)).toEqual({ kind: "help" });
  });

  it("Mensaje <10 dígitos> | texto exacto (puede llevar «|»)", () => {
    expect(
      parseOperation("Mensaje 55 1234-5678 | Hola Ana | te espero"),
    ).toEqual({
      kind: "message",
      phone: "5512345678",
      text: "Hola Ana | te espero",
    });
    for (const bad of [
      "Mensaje 5512345678",
      "Mensaje 5512345678 |   ",
      "Mensaje 551234567 | hola",
      "Mensaje Ana López | hola",
      "Mensaje | hola",
      `Mensaje 5512345678 | ${"x".repeat(251)}`,
    ])
      expect(parseOperation(bad)).toEqual({ kind: "help" });
    expect(
      parseOperation(`Mensaje 5512345678 | ${"x".repeat(250)}`),
    ).toMatchObject({ kind: "message" });
  });

  it("escritos directo (sin plan) no ejecutan nada", async () => {
    const send = vi.fn();
    for (const operation of [
      parseOperation(`Mover ${ID} | ${NEW_AT}`),
      parseOperation("Mensaje 5512345678 | hola"),
    ]) {
      if (!operation) throw new Error();
      const reply = await executeOperation({
        operation,
        task: { id: "t", operatorId: "op-1" } as ChatTask,
        store: memoryPayments([ana], [charge()]),
        gateway,
        allowed: async () => true,
        now: () => NOW,
        simulated: false,
      });
      expect(reply).toContain("se propone como plan");
    }
    expect(send).not.toHaveBeenCalled();
  });
});

describe("Charge.id de la API v1 = id que aceptan Recordar, Asistencia y Mover", () => {
  it("los ids que crean los borradores (16 hex) pasan por los comandos", async () => {
    const store = memoryPayments([ana]);
    const task = { id: "app-approve:plan1:1", operatorId: "op-1" } as ChatTask;
    const prepared = await prepareDrafts({
      entries: [
        {
          query: ana.phone,
          amountMinor: 65000,
          appointmentAt: "2026-12-15T10:00:00-06:00",
          concept: "Consulta",
        },
      ],
      task: { ...task, id: `${task.id}:1` },
      store,
      allowed: async () => true,
      now: () => NOW,
    });
    if ("error" in prepared) throw new Error(prepared.error);
    const [created] = prepared.charges;
    if (!created) throw new Error();
    // El mismo id que espera el worker para un paso `chargeNew`.
    expect(created.id).toBe(chargeNewDraftId(task.id, 1));
    // Lo que ve la app en GET /v1/charges y /v1/agenda.
    const { id } = toAppCharge(created, null);
    expect(id).toMatch(/^[a-f0-9]{16}$/);
    expect(parseOperation(`Recordar ${id} | ${NEW_AT}`)).toMatchObject({
      kind: "remind",
      id,
    });
    expect(parseOperation(`Asistencia ${id} | asistió`)).toMatchObject({
      kind: "attendance",
      id,
    });
    expect(parseOperation(`Mover ${id} | ${NEW_AT}`)).toMatchObject({
      kind: "move",
      id,
    });
  });
});

describe("POST /v1/plans: Mover", () => {
  it("propone un paso move con el resumen del paciente y la fecha", async () => {
    const { propose, store } = setup({ charges: [charge()] });
    const result = await propose([`Mover ${ID} | ${NEW_AT}`]);
    expect(result.kind).toBe("created");
    if (result.kind !== "created") return;
    expect(result.plan.steps).toEqual([
      expect.objectContaining({
        n: 1,
        kind: "move",
        state: "pending",
        summary: expect.stringMatching(
          /Mover la cita de \*Ana López\* al .*17/,
        ),
      }),
    ]);
    // Proponer no toca la cita.
    expect(store.charges[0]?.appointmentAt).toBe("2026-12-15T10:00:00-06:00");
  });

  it("rechaza cita de otra operadora, fecha pasada, cancelada, sin cambio pedido o repetida", async () => {
    for (const [charges, steps, text] of [
      [
        [charge({ operatorId: "op-2" })],
        [`Mover ${ID} | ${NEW_AT}`],
        "Paso 1: esa cita no existe o no es tuya.",
      ],
      [[], [`Mover ${ID} | ${NEW_AT}`], "esa cita no existe o no es tuya"],
      [
        [charge()],
        [`Mover ${ID} | 2026-12-14T11:59:00-06:00`],
        "Paso 1: la nueva fecha de la cita ya pasó.",
      ],
      [
        [charge({ attendance: "cancelled" })],
        [`Mover ${ID} | ${NEW_AT}`],
        "esa cita está cancelada",
      ],
      [
        [charge({ flow: { step: "paid", updatedAt: NOW.toISOString() } })],
        [`Mover ${ID} | ${NEW_AT}`],
        "esa cita no tiene un cambio de horario pedido por el paciente",
      ],
      [
        [withoutFlow()],
        [`Mover ${ID} | ${NEW_AT}`],
        "solo se puede mover cuando el paciente pidió cambiarla",
      ],
      [
        [charge()],
        [`Mover ${ID} | ${NEW_AT}`, `Mover ${ID} | 2026-12-18T12:00:00-06:00`],
        "Paso 2: esa cita ya se mueve en este plan.",
      ],
      [[charge()], [`Mover ${ID} | mañana`], "formato inválido"],
    ] as const) {
      const { propose, assistant } = setup({ charges: [...charges] });
      expect(await reason(await propose([...steps]))).toContain(text);
      expect(assistant.plans).toEqual([]);
    }
  });

  it("al aprobar corre el camino existente: reschedule, aviso al paciente y charge.updated", async () => {
    const { propose, assistant, store } = setup({ charges: [charge()] });
    const created = await propose([`Mover ${ID} | ${NEW_AT}`]);
    if (created.kind !== "created") throw new Error();
    await approveAppPlan({
      assistant,
      operatorId: "op-1",
      now: NOW,
      planId: created.plan.id,
      selection: "all",
    });
    const send = vi.fn(async () => {});
    const sender = { send, sendImage: vi.fn(), sendTemplate: vi.fn() };
    const after = vi.fn(async () => {});
    await runQueuedPlan({
      store,
      assistant,
      gateway,
      now: () => NOW,
      simulated: false,
      hasOperator: () => true,
      // Lo mismo que arma el worker (flows.ts) con el flujo de cita.
      move: (step) =>
        moveAppointment(
          { send: sender, store, now: () => NOW, simulated: false },
          step,
        ),
      after,
    });
    expect(store.charges[0]).toMatchObject({
      appointmentAt: NEW_AT,
      flow: { step: "offer" },
    });
    expect(send).toHaveBeenCalledWith(ana.phone, {
      text: expect.stringContaining("tu cita quedó"),
    });
    expect(after).toHaveBeenCalledWith(
      [expect.objectContaining({ kind: "move", chargeId: ID })],
      expect.any(String),
    );
    const plan = await assistant.getPlan(created.plan.id);
    if (!plan) throw new Error();
    expect(toAppPlan(plan, NOW).steps[0]).toMatchObject({
      state: "done",
      result: expect.stringContaining("Moví la cita de *Ana López*"),
    });
  });
});

describe("POST /v1/plans: Mensaje", () => {
  const MSG = "Mensaje 5512345678 | Hola Ana, ¿te queda a las 5?";

  it("sin la ventana de WhatsApp configurada, Mensaje no está activado", async () => {
    const { propose } = setup();
    expect(await reason(await propose([MSG]))).toBe(
      "Paso 1: los mensajes a pacientes no están activados en este consultorio.",
    );
  });

  it("el resumen muestra al paciente y el texto exacto", async () => {
    const { propose } = setup({ messages: OPEN });
    const result = await propose([MSG]);
    if (result.kind !== "created") throw new Error(await reason(result));
    expect(result.plan.steps).toEqual([
      expect.objectContaining({
        kind: "message",
        summary:
          "💬 Mensaje a *Ana López* · 55 1234 5678: «Hola Ana, ¿te queda a las 5?»",
      }),
    ]);
  });

  it("rechaza sin consentimiento, con BAJA, ventana cerrada, ajeno, repetido o más de 3", async () => {
    const optedOut = setup({ messages: OPEN });
    await optedOut.store.optOut(ana.phone, NOW);
    expect(await reason(await optedOut.propose([MSG]))).toBe(
      "Paso 1: *Ana López* no tiene permiso para recibir mensajes (sin consentimiento o pidió BAJA).",
    );
    for (const [messages, steps, text] of [
      [
        OPEN,
        ["Mensaje 5511112222 | hola"],
        "*Luis Peña* no tiene permiso para recibir mensajes",
      ],
      [
        windowOf({}),
        [MSG],
        "Paso 1: la ventana de 24 h de WhatsApp con *Ana López* está cerrada: solo se le puede escribir si te escribió en las últimas 24 horas.",
      ],
      [
        windowOf({ [ana.phone]: new Date(NOW.getTime() - 24 * 3_600_000) }),
        [MSG],
        "está cerrada",
      ],
      [
        OPEN,
        ["Mensaje 5599998888 | hola"],
        "Paso 1: ese teléfono no es de un paciente de tu consultorio.",
      ],
      [
        OPEN,
        [MSG, "Mensaje 5512345678 | otra vez"],
        "Paso 2: ya hay un mensaje para ese paciente en el plan.",
      ],
    ] as const) {
      const { propose, assistant } = setup({ messages });
      expect(await reason(await propose([...steps]))).toContain(text);
      expect(assistant.plans).toEqual([]);
    }
    const many = [1, 2, 3, 4].map((i) => ({
      alias: `Paciente ${i}`,
      phone: `551000000${i}`,
      consent: true,
      reminders: true,
    }));
    const { propose } = setup({
      patients: many,
      messages: windowOf(Object.fromEntries(many.map((p) => [p.phone, NOW]))),
    });
    expect(
      await reason(await propose(many.map((p) => `Mensaje ${p.phone} | hola`))),
    ).toBe("Paso 4: máximo 3 mensajes a pacientes por plan.");
  });

  it("lo que llega en medios (foto o audio) no se vuelve mensaje", async () => {
    const draft = await buildPlanSteps(
      {
        task: { id: "t", operatorId: "op-1" } as ChatTask,
        store: memoryPayments([ana]),
        allowed: async () => true,
        now: () => NOW,
        origin: "media",
        calendar: false,
        messages: OPEN,
      },
      [MSG],
    );
    expect(draft.steps).toEqual([]);
    expect(draft.rejected).toEqual([
      {
        index: 0,
        reason: "lo que llega en medios no se vuelve mensaje a un paciente",
      },
    ]);
  });
});

describe("ejecutar un Mensaje aprobado", () => {
  const sender = () => {
    const send = vi.fn<PatientSender["send"]>(async () => {});
    const sendTemplate = vi.fn<PatientSender["sendTemplate"]>(async () => true);
    return { send, sendImage: vi.fn(), sendTemplate };
  };

  async function approved(messages: PatientWindow) {
    const s = setup({ messages: OPEN });
    const created = await s.propose(["Mensaje 5512345678 | Hola Ana | 5 pm"]);
    if (created.kind !== "created") throw new Error(await reason(created));
    await approveAppPlan({
      assistant: s.assistant,
      operatorId: "op-1",
      now: NOW,
      planId: created.plan.id,
      selection: "all",
    });
    const patient = sender();
    const run = (extra: { message?: boolean } = { message: true }) =>
      runQueuedPlan({
        store: s.store,
        assistant: s.assistant,
        gateway,
        now: () => NOW,
        simulated: false,
        hasOperator: () => true,
        ...(extra.message
          ? {
              message: (step) =>
                sendPatientMessage(
                  {
                    store: s.store,
                    window: messages,
                    now: () => NOW,
                    send: patient,
                    simulated: false,
                  },
                  step,
                ),
            }
          : {}),
      });
    const result = async () =>
      toAppPlan(
        (await s.assistant.getPlan(created.plan.id)) ?? (undefined as never),
        NOW,
      ).steps[0];
    return { ...s, patient, run, result };
  }

  it("manda el texto exacto como mensaje libre, nunca plantilla", async () => {
    const { run, patient, result } = await approved(OPEN);
    await run();
    expect(patient.send).toHaveBeenCalledWith(ana.phone, {
      text: "Hola Ana | 5 pm",
    });
    expect(patient.sendTemplate).not.toHaveBeenCalled();
    expect(await result()).toMatchObject({
      state: "done",
      result: "💬 Le escribí a *Ana López*: «Hola Ana | 5 pm»",
    });
  });

  it("ventana cerrada al ejecutar: no se envía y el paso queda fallido con el motivo", async () => {
    const { run, patient, result } = await approved(windowOf({}));
    await run();
    expect(patient.send).not.toHaveBeenCalled();
    expect(patient.sendTemplate).not.toHaveBeenCalled();
    expect(await result()).toMatchObject({
      state: "failed",
      result:
        "⚠️ No le escribí a *Ana López*: la ventana de 24 h de WhatsApp con *Ana López* está cerrada: solo se le puede escribir si te escribió en las últimas 24 horas.",
    });
  });

  it("BAJA entre proponer y aprobar: no se envía", async () => {
    const { run, patient, result, store } = await approved(OPEN);
    await store.optOut(ana.phone, NOW);
    await run();
    expect(patient.send).not.toHaveBeenCalled();
    expect(await result()).toMatchObject({
      state: "failed",
      result: expect.stringContaining("pidió BAJA"),
    });
  });

  it("WhatsApp lo rechaza o el worker no tiene cómo enviar: fallido, no se pierde", async () => {
    const rejected = await approved(OPEN);
    rejected.patient.send.mockRejectedValueOnce(new Error("24h"));
    await rejected.run();
    expect(await rejected.result()).toMatchObject({
      state: "failed",
      result:
        "⚠️ No le escribí a *Ana López*: WhatsApp no aceptó el mensaje. No se reintenta.",
    });
    const unwired = await approved(OPEN);
    await unwired.run({});
    expect(await unwired.result()).toMatchObject({
      state: "failed",
      result:
        "⚠️ No le escribí a *Ana López*: los mensajes a pacientes no están activados en este consultorio.",
    });
  });

  it("en simulación no se envía nada", async () => {
    const patient = sender();
    const out = await sendPatientMessage(
      {
        store: memoryPayments([ana]),
        window: OPEN,
        now: () => NOW,
        send: patient,
        simulated: true,
      },
      { phone: ana.phone, alias: ana.alias, text: "hola" },
    );
    expect(out).toBe("SIMULACIÓN. 💬 Le escribí a *Ana López*: «hola»");
    expect(patient.send).not.toHaveBeenCalled();
  });
});
