import { describe, expect, it, vi } from "vitest";
import {
  PATIENT_BUTTONS as B,
  type Charge,
  decide,
  executeOperation,
  type FlowChange,
  freeSlots,
  handlePatientMessage,
  markInboundRead,
  moveAppointment,
  offerToPatient,
  type PatientFlowDeps,
  type PatientSender,
  type PaymentEvent,
  type PaymentGateway,
  type PaymentStore,
  type PaymentTransaction,
  type PlanRecord,
  parseOperation,
  paymentMatches,
  promptFor,
  releaseStaleMoves,
  stepBeforeMove,
} from "./index.js";

const now = new Date("2026-12-10T18:00:00Z");
const base: Charge = {
  id: "abcdef0123456789",
  operatorId: "op",
  patient: {
    alias: "Valeria Ruiz",
    phone: "5512345678",
    consent: true,
    reminders: true,
  },
  amountMinor: 55000,
  totalMinor: 55000,
  depositMinor: 20000,
  concept: "Consulta",
  appointmentAt: "2026-12-11T17:00-06:00",
  createdAt: now.toISOString(),
  draftExpiresAt: now.toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: { step: "offer", updatedAt: now.toISOString() },
};
const at = (
  step: NonNullable<Charge["flow"]>["step"],
  extra: Partial<Charge> = {},
) => ({
  ...base,
  ...extra,
  flow: { step, updatedAt: now.toISOString(), ...(extra.flow ?? {}) },
});
const button = (id: string) => ({ kind: "button" as const, id });
const text = (t: string) => ({ kind: "text" as const, text: t });

describe("patient flow decisions", () => {
  it("follows the landing script: pay, amount, CoDi, method, phone", () => {
    expect(decide(at("offer"), button(B.pagar)).change).toEqual({
      step: "amount",
    });
    expect(decide(at("amount"), button(B.anticipo)).change).toEqual({
      step: "codi",
      amountMinor: 20000,
    });
    expect(decide(at("amount"), button(B.total)).change).toEqual({
      step: "codi",
      amountMinor: 55000,
    });
    expect(decide(at("codi"), button(B.codiAyuda)).change?.step).toBe("learn");
    expect(decide(at("learn"), button(B.codiListo)).change?.step).toBe(
      "method",
    );
    expect(decide(at("method"), button(B.push)).change?.step).toBe("phone");
    expect(decide(at("phone"), button(B.telSi))).toEqual({
      change: { step: "waiting", payMethod: "push", payPhone: "5512345678" },
      action: { kind: "pay" },
    });
  });

  it("without a deposit, «Pagar ahora» charges the total and skips the amount", () => {
    const { depositMinor: _, ...noDeposit } = base;
    expect(decide({ ...noDeposit }, button(B.pagar)).change).toEqual({
      step: "codi",
      amountMinor: 55000,
    });
  });

  it("QR pays right away; another phone needs exactly 10 digits", () => {
    expect(decide(at("method"), button(B.qr))).toEqual({
      change: { step: "waiting", payMethod: "qr" },
      action: { kind: "pay" },
    });
    expect(decide(at("other_phone"), text("55 9876 5432")).change).toEqual({
      step: "waiting",
      payMethod: "push",
      payPhone: "5598765432",
    });
    expect(decide(at("other_phone"), text("+52 1 55")).change).toBeUndefined();
  });

  it("ignores buttons from another step: the question repeats", () => {
    expect(decide(at("offer"), button(B.qr))).toEqual({
      action: { kind: "none" },
    });
    expect(decide(at("amount"), button(B.pagar)).change).toBeUndefined();
    // «Anticipo» sin anticipo configurado no cambia el monto.
    const { depositMinor: _, ...noDeposit } = base;
    expect(
      decide(
        { ...noDeposit, flow: { step: "amount", updatedAt: "" } },
        button(B.anticipo),
      ).change,
    ).toBeUndefined();
  });

  it("«Necesito cambiar» asks for slots; a slot proposes the move", () => {
    expect(decide(at("offer"), button(B.cambiar))).toEqual({
      change: { step: "reschedule" },
      action: { kind: "slots" },
    });
    expect(decide(at("remind"), button(B.cambiar)).change).toEqual({
      step: "reschedule",
      confirmed: "reschedule",
    });
    const slots = ["2026-12-12T10:00-06:00"];
    expect(
      decide(
        at("reschedule", {
          flow: { step: "reschedule", updatedAt: "", slots },
        }),
        button("pac_slot_0"),
      ),
    ).toEqual({
      change: { step: "moving" },
      action: { kind: "move", at: slots[0] },
    });
    // Un botón de un horario que no se ofreció no hace nada.
    expect(
      decide(at("reschedule"), button("pac_slot_2")).change,
    ).toBeUndefined();
    expect(decide(at("reschedule"), text("el lunes en la tarde"))).toEqual({
      change: { step: "handoff" },
      action: { kind: "handoff", text: "el lunes en la tarde" },
    });
  });

  it("«Ahí estaré» confirms attendance and closes the conversation", () => {
    expect(decide(at("remind"), button(B.vengo))).toEqual({
      change: { step: "closed", confirmed: "yes" },
      action: { kind: "confirmed" },
    });
  });

  it("button titles fit WhatsApp's 20 characters and ids are allowlisted", () => {
    for (const step of [
      "offer",
      "amount",
      "codi",
      "learn",
      "method",
      "phone",
      "paid",
    ] as const)
      for (const b of promptFor(step, at(step), "Consultorio Dra. López")
        .buttons ?? []) {
        expect(b.title.length).toBeLessThanOrEqual(20);
        expect(b.id).toMatch(/^pac_[a-z0-9_]{1,24}$/);
      }
    expect(promptFor("phone", at("phone"), "x").text).toContain("55 •••• 5678");
  });
});

function harness(charge: Charge, gateway: Partial<PaymentGateway> = {}) {
  let current: Charge = { ...charge };
  const sent: unknown[] = [];
  const notes: string[] = [];
  const store = {
    get: vi.fn(async () => current),
    movingFlows: vi.fn(async () =>
      current.flow?.step === "moving" ? [current] : [],
    ),
    activeFlow: vi.fn(async () => current),
    patients: vi.fn(async () => [base.patient]),
    advanceFlow: vi.fn(
      async (_id: string, from: string, change: FlowChange) => {
        if (current.flow?.step !== from) return false;
        const { step, slots, confirmed, ...rest } = change;
        current = {
          ...current,
          ...rest,
          flow: {
            ...(current.flow ?? { updatedAt: "" }),
            step,
            ...(slots ? { slots } : {}),
            ...(confirmed ? { confirmed } : {}),
          },
        };
        return true;
      },
    ),
    startPayment: vi.fn(async () => {
      if (current.status !== "offered") return null;
      current = {
        ...current,
        status: "sending",
        approvedAt: now.toISOString(),
      };
      return current;
    }),
    creationResult: vi.fn(async () => {}),
    reschedule: vi.fn(async (_id: string, appointmentAt: string) => {
      current = { ...current, appointmentAt };
      return current;
    }),
  } as unknown as PaymentStore;
  const send: PatientSender = {
    send: vi.fn(async (_phone, m) => {
      sent.push(m);
    }),
    sendImage: vi.fn(async () => {}),
    sendTemplate: vi.fn(async () => false),
    hasTemplate: vi.fn(() => false),
  };
  const deps: PatientFlowDeps = {
    store,
    gateway: {
      create: vi.fn(async () => ({
        status: "accepted" as const,
        transactionId: "01M3QR5E7XHXMNZDEPFH3JAWS0",
        codiId: "00000000000000000000",
      })),
      get: vi.fn(async () => null),
      ...gateway,
    },
    send,
    now: () => now,
    simulated: false,
    clinic: async () => "Consultorio Dra. López",
    // El paciente escribió hace un minuto: ventana de 24 h abierta.
    window: { lastInbound: async () => new Date(now.getTime() - 60_000) },
    // Lo que la operadora debe saber llega a la app como `patient.alert`.
    alert: vi.fn(async (_c, kind) => {
      notes.push(kind);
    }),
  };
  const message = (
    input: { kind: "button"; id: string } | { kind: "text"; text: string },
  ) => ({
    id: "m",
    businessId: "b",
    phone: "5512345678",
    input,
    receivedAt: now.toISOString(),
  });
  return { deps, store, send, sent, notes, message, get: () => current };
}

describe("handlePatientMessage", () => {
  it("walks to a push to the phone the patient chose, with the chosen amount", async () => {
    const h = harness(at("offer"));
    await handlePatientMessage(h.deps, h.message(button(B.pagar)));
    await handlePatientMessage(h.deps, h.message(button(B.anticipo)));
    await handlePatientMessage(h.deps, h.message(button(B.codiSi)));
    await handlePatientMessage(h.deps, h.message(button(B.push)));
    await handlePatientMessage(h.deps, h.message(button(B.telOtro)));
    await handlePatientMessage(h.deps, h.message(text("5598765432")));
    expect(h.deps.gateway.create).toHaveBeenCalledTimes(1);
    const pushed = vi.mocked(h.deps.gateway.create).mock.calls[0]?.[0];
    expect(pushed?.amountMinor).toBe(20000);
    expect(pushed?.patient.phone).toBe("5598765432");
    expect(h.sent.at(-1)).toMatchObject({
      text: expect.stringContaining("$200"),
    });
    expect(h.notes.at(-1)).toBe("payment_sent");
  });

  it("repeats the question when the answer does not apply and never pays twice", async () => {
    const h = harness(at("waiting", { payMethod: "push" }));
    await handlePatientMessage(h.deps, h.message(button(B.telSi)));
    expect(h.deps.gateway.create).not.toHaveBeenCalled();
    expect(h.sent.at(-1)).toMatchObject({
      text: expect.stringContaining("Ya te mandé"),
    });
  });

  it("QR sends the image and tells the operator", async () => {
    const createQr = vi.fn(async () => ({
      status: "accepted" as const,
      qrId: "35a13c183a",
      image: "iVBORw0KGgo=",
    }));
    const h = harness(at("method", { amountMinor: 55000 }), { createQr });
    await handlePatientMessage(h.deps, h.message(button(B.qr)));
    expect(createQr).toHaveBeenCalledTimes(1);
    expect(h.store.creationResult).toHaveBeenCalledWith(
      base.id,
      { status: "accepted", qrId: "35a13c183a" },
      now,
    );
    expect(h.send.sendImage).toHaveBeenCalledWith(
      "5512345678",
      "iVBORw0KGgo=",
      expect.stringContaining("$550"),
    );
    expect(h.notes.at(-1)).toBe("payment_sent");
  });

  it("QR image that cannot be sent: the client is told and the operator gets payment_failed", async () => {
    const createQr = vi.fn(async () => ({
      status: "accepted" as const,
      qrId: "35a13c183a",
      image: "iVBORw0KGgo=",
    }));
    const h = harness(at("method", { amountMinor: 55000 }), { createQr });
    vi.mocked(h.send.sendImage).mockRejectedValueOnce(
      new Error("Invalid image"),
    );
    await expect(
      handlePatientMessage(h.deps, h.message(button(B.qr))),
    ).resolves.toBe(true);
    expect(createQr).toHaveBeenCalledTimes(1);
    expect(h.sent.at(-1)).toEqual({
      text: "No pude mandarte el código QR. Consultorio Dra. López te contactará para cobrarte.",
    });
    expect(h.notes).toEqual(["payment_failed"]);
  });

  it("D28: read + typing once, before the reply, with the inbound wamid", async () => {
    const h = harness(at("offer"));
    const order: string[] = [];
    h.send.markRead = vi.fn(async (_id: string, typing: boolean) => {
      order.push(`read typing=${typing}`);
    });
    vi.mocked(h.send.send).mockImplementation(async () => {
      order.push("reply");
    });
    await handlePatientMessage(h.deps, {
      ...h.message(button(B.pagar)),
      waMessageId: "wamid.TEST0000000000",
    });
    expect(h.send.markRead).toHaveBeenCalledTimes(1);
    expect(h.send.markRead).toHaveBeenCalledWith("wamid.TEST0000000000", true);
    expect(order).toEqual(["read typing=true", "reply"]);
  });

  it("D28: a failing read receipt never blocks the reply; without wamid or after BAJA nothing is marked", async () => {
    const h = harness(at("offer"));
    h.send.markRead = vi.fn(async () => {
      throw new Error("boom");
    });
    await handlePatientMessage(h.deps, {
      ...h.message(button(B.pagar)),
      waMessageId: "wamid.TEST0000000000",
    });
    expect(h.sent).toHaveLength(1);
    // Sin wamid (mensajes guardados antes de D28): no se llama.
    const old = harness(at("offer"));
    old.send.markRead = vi.fn(async () => {});
    await handlePatientMessage(old.deps, old.message(button(B.pagar)));
    expect(old.send.markRead).not.toHaveBeenCalled();
    // Con BAJA: se cierra sin contestar y sin palomitas.
    const optedOut = harness(at("offer"));
    optedOut.send.markRead = vi.fn(async () => {});
    vi.mocked(optedOut.store.patients).mockResolvedValue([
      { ...base.patient, consent: false },
    ] as never);
    await handlePatientMessage(optedOut.deps, {
      ...optedOut.message(button(B.pagar)),
      waMessageId: "wamid.TEST0000000000",
    });
    expect(optedOut.send.markRead).not.toHaveBeenCalled();
    expect(optedOut.sent).toHaveLength(0);
  });

  it("D28: a window-only message is marked read without typing; never with BAJA or in preview", async () => {
    const h = harness(at("closed"));
    h.send.markRead = vi.fn(async () => {});
    const receipt = {
      phone: "5512345678",
      waMessageId: "wamid.TEST0000000000",
    };
    expect(await markInboundRead(h.deps, receipt)).toBe(true);
    expect(h.send.markRead).toHaveBeenCalledWith("wamid.TEST0000000000", false);
    expect(h.sent).toHaveLength(0);
    vi.mocked(h.store.patients).mockResolvedValue([
      { ...base.patient, consent: false },
    ] as never);
    expect(await markInboundRead(h.deps, receipt)).toBe(false);
    expect(await markInboundRead({ ...h.deps, simulated: true }, receipt)).toBe(
      false,
    );
    expect(h.send.markRead).toHaveBeenCalledTimes(1);
  });

  it("reschedule offers calendar slots and leaves the move to the operator", async () => {
    const h = harness(at("paid", { status: "verified" }));
    const proposeMove = vi.fn(async () => true);
    h.deps.slots = async () => [
      "2026-12-12T10:00-06:00",
      "2026-12-14T09:00-06:00",
    ];
    h.deps.proposeMove = proposeMove;
    await handlePatientMessage(h.deps, h.message(button(B.cambiar)));
    expect(h.sent.at(-1)).toMatchObject({
      buttons: [{ id: "pac_slot_0" }, { id: "pac_slot_1" }],
    });
    await handlePatientMessage(h.deps, h.message(button("pac_slot_1")));
    expect(proposeMove).toHaveBeenCalledWith(
      expect.anything(),
      "2026-12-14T09:00-06:00",
    );
    expect(h.store.reschedule).not.toHaveBeenCalled();
  });

  it("free text while rescheduling goes to the operator", async () => {
    const h = harness(at("reschedule"));
    await handlePatientMessage(h.deps, h.message(text("¿el lunes a las 6?")));
    expect(h.notes.at(-1)).toBe("patient_message");
    expect(h.get().flow?.step).toBe("handoff");
  });

  it("returns false when the phone has no open appointment", async () => {
    const h = harness(at("offer"));
    vi.mocked(h.store.activeFlow).mockResolvedValueOnce(null);
    expect(await handlePatientMessage(h.deps, h.message(button(B.pagar)))).toBe(
      false,
    );
  });

  it("moving the appointment tells the patient", async () => {
    const h = harness(at("moving", { status: "verified" }));
    const reply = await moveAppointment(h.deps, {
      chargeId: base.id,
      at: "2026-12-12T10:00-06:00",
    });
    expect(reply).toContain("Moví la cita");
    expect(h.sent.at(-1)).toMatchObject({
      text: expect.stringContaining("tu cita quedó"),
    });
  });
});

describe("approve with the patient flow", () => {
  it("offers instead of pushing", async () => {
    const offered = { ...base };
    const store = {
      get: vi.fn(async () => ({ ...base, status: "draft" })),
      patients: vi.fn(async () => [base.patient]),
      offer: vi.fn(async () => offered),
      approve: vi.fn(),
      list: vi.fn(async () => []),
    } as unknown as PaymentStore;
    const gateway = {
      create: vi.fn(),
      get: vi.fn(),
    } as unknown as PaymentGateway;
    const offer = vi.fn(async () => true);
    const reply = await executeOperation({
      operation: { kind: "approve", ids: [base.id] },
      task: { id: "t", operatorId: "op", command: "operacion", grantId: "g" },
      store,
      gateway,
      allowed: async () => true,
      now: () => now,
      simulated: false,
      offer,
    });
    expect(offer).toHaveBeenCalledWith(offered);
    expect(gateway.create).not.toHaveBeenCalled();
    expect(store.approve).not.toHaveBeenCalled();
    expect(reply).toContain("anticipo *$200.00*");
  });
});

describe("sin CLABE activa: solo confirmar asistencia", () => {
  const task = {
    id: "t",
    operatorId: "op",
    command: "operacion" as const,
    grantId: "g",
  };
  const approve = (d: {
    offer?: (c: Charge) => Promise<boolean>;
    canCharge: () => Promise<boolean>;
    store: PaymentStore;
    gateway: PaymentGateway;
  }) =>
    executeOperation({
      operation: { kind: "approve", ids: [base.id] },
      task,
      allowed: async () => true,
      now: () => now,
      simulated: false,
      ...d,
    });
  const draftStore = (offered: Charge) =>
    ({
      get: vi.fn(async () => ({ ...base, status: "draft" })),
      patients: vi.fn(async () => [base.patient]),
      offer: vi.fn(async () => offered),
      approve: vi.fn(),
      list: vi.fn(async () => []),
    }) as unknown as PaymentStore;
  const gateway = () =>
    ({ create: vi.fn(), get: vi.fn() }) as unknown as PaymentGateway;

  it("al aprobar pide asistencia, no pago, y se lo dice a la operadora", async () => {
    const offered = at("offer", { flow: { attendanceOnly: true } as never });
    const store = draftStore(offered);
    const g = gateway();
    const offer = vi.fn(async () => true);
    const reply = await approve({
      store,
      gateway: g,
      offer,
      canCharge: async () => false,
    });
    expect(store.offer).toHaveBeenCalledWith(base.id, "op", now, {
      attendanceOnly: true,
    });
    expect(offer).toHaveBeenCalledWith(offered);
    expect(g.create).not.toHaveBeenCalled();
    expect(reply).toContain("confirme su cita");
    expect(reply).toContain("CLABE aún no está activa");
    expect(reply).toContain("sin cobro");
  });

  it("si falla la consulta de la cuenta, tampoco cobra", async () => {
    const store = draftStore(
      at("offer", { flow: { attendanceOnly: true } as never }),
    );
    await approve({
      store,
      gateway: gateway(),
      offer: vi.fn(async () => true),
      canCharge: async () => {
        throw new Error("mongo");
      },
    });
    expect(store.offer).toHaveBeenCalledWith(base.id, "op", now, {
      attendanceOnly: true,
    });
  });

  it("sin flujo de cita deja el borrador y no llama a pey", async () => {
    const store = draftStore(base);
    const g = gateway();
    const reply = await approve({
      store,
      gateway: g,
      canCharge: async () => false,
    });
    expect(store.approve).not.toHaveBeenCalled();
    expect(g.create).not.toHaveBeenCalled();
    expect(reply).toContain("No le mandé el cobro");
  });

  it("con CLABE activa sigue el flujo normal de pago", async () => {
    const store = draftStore(base);
    await approve({
      store,
      gateway: gateway(),
      offer: vi.fn(async () => true),
      canCharge: async () => true,
    });
    expect(store.offer).toHaveBeenCalledWith(base.id, "op", now, undefined);
  });

  it("al cliente: plantilla de recordatorio, sin hablar de pago", async () => {
    const c = at("offer", { flow: { attendanceOnly: true } as never });
    const h = harness(c);
    vi.mocked(h.send.hasTemplate).mockImplementation(
      (name) => name === "recordatorio" || name === "apartar",
    );
    vi.mocked(h.send.sendTemplate).mockResolvedValue(true);
    expect(await offerToPatient(h.deps, c)).toBe(true);
    // La cita es mañana: «recordatorio», nunca la de «apartar» con el monto.
    expect(h.send.sendTemplate).toHaveBeenCalledWith(
      base.patient.phone,
      "recordatorio",
      ["Valeria", "Consultorio Dra. López", expect.any(String)],
      [B.vengo, B.cambiar],
    );
  });

  it("sin plantilla, dentro de la ventana: mensaje libre sin pago", async () => {
    const c = at("offer", { flow: { attendanceOnly: true } as never });
    const h = harness(c);
    expect(await offerToPatient(h.deps, c)).toBe(true);
    const prompt = h.sent.at(-1) as { text: string; buttons: { id: string }[] };
    expect(prompt.text).toContain("¿Nos confirmas que vienes?");
    expect(prompt.text).not.toMatch(/pag|CoDi|\$/i);
    expect(prompt.buttons.map((b) => b.id)).toEqual([B.vengo, B.cambiar]);
  });

  it("«Ahí estaré» confirma y avisa; nunca llega a pagar", async () => {
    const h = harness(at("offer", { flow: { attendanceOnly: true } as never }));
    await handlePatientMessage(h.deps, h.message(button(B.vengo)));
    expect(h.get().flow).toMatchObject({ step: "closed", confirmed: "yes" });
    expect(h.notes.at(-1)).toContain("attendance_confirmed");
    expect(h.deps.gateway.create).not.toHaveBeenCalled();
    // «Sí, confirmo» (payload de pagar en las plantillas) también confirma y
    // nunca abre el pago.
    const again = harness(
      at("offer", { flow: { attendanceOnly: true } as never }),
    );
    await handlePatientMessage(again.deps, again.message(button(B.pagar)));
    expect(again.get().flow).toMatchObject({
      step: "closed",
      confirmed: "yes",
    });
    expect(again.deps.gateway.create).not.toHaveBeenCalled();
    // Texto libre: repite la pregunta, sin avanzar.
    const other = harness(
      at("offer", { flow: { attendanceOnly: true } as never }),
    );
    await handlePatientMessage(other.deps, other.message(text("hola")));
    expect(other.get().flow?.step).toBe("offer");
    expect(promptFor("closed", again.get(), "C").text).toContain(
      "está confirmada.",
    );
  });
});

describe("Cobrar with a deposit", () => {
  it("parses «anticipo N» and rejects a deposit that is not below the total", () => {
    const ok = parseOperation(
      "Cobrar Ana | 550 | 2026-12-11T17:00-06:00 | Consulta | anticipo 200",
    );
    expect(ok).toMatchObject({
      kind: "drafts",
      entries: [{ amountMinor: 55000, depositMinor: 20000 }],
    });
    expect(
      parseOperation(
        "Cobrar Ana | 550 | 2026-12-11T17:00-06:00 | Consulta | anticipo 550",
      )?.kind,
    ).toBe("help");
  });
});

describe("QR payments", () => {
  const event: PaymentEvent = {
    id: "e",
    transactionId: "01M3QR8H0RH0XBCKYYD242YXNV",
    amountMinor: 55000,
    apiKeyId: "a",
    bankAccountId: "b",
    datePaid: 1,
    chargeId: base.id,
    codiQrId: "35a13c183a",
  };
  const tx: PaymentTransaction = {
    id: event.transactionId,
    amountMinor: 55000,
    status: "PAID",
    currency: "MXN",
    payableType: "API_CODI_QR",
    paymentMethod: "CODI",
    chargeId: base.id,
  };
  const qr: Charge = {
    ...base,
    status: "pending",
    approvedAt: now.toISOString(),
    payMethod: "qr",
    codiId: "35a13c183a",
  };
  it("credit a QR charge only with its own QR id and QR payable type", () => {
    expect(paymentMatches(qr, event, tx)).toBe(true);
    expect(paymentMatches(qr, { ...event, codiQrId: "otroqr1234" }, tx)).toBe(
      false,
    );
    expect(
      paymentMatches(qr, event, { ...tx, payableType: "API_CODI_PN" }),
    ).toBe(false);
    // Un cobro push no se acredita con un pago QR.
    expect(paymentMatches({ ...qr, payMethod: "push" }, event, tx)).toBe(false);
  });
});

describe("freeSlots", () => {
  it("offers one free hour per day from tomorrow, skipping Sundays and busy times", () => {
    // Jueves 10 dic 12:00 en CDMX.
    const slots = freeSlots(
      [{ start: "2026-12-11T09:00-06:00", end: "2026-12-11T11:00-06:00" }],
      now,
    );
    expect(slots).toEqual([
      "2026-12-11T11:00-06:00",
      "2026-12-12T09:00-06:00",
      "2026-12-14T09:00-06:00",
    ]);
  });
});

describe("BAJA", () => {
  it("closes the conversation without replying when consent was withdrawn", async () => {
    const h = harness(at("codi"));
    (h.store as unknown as { patients: unknown }).patients = vi.fn(async () => [
      { ...base.patient, consent: false },
    ]);
    expect(
      await handlePatientMessage(h.deps, h.message(button(B.codiSi))),
    ).toBe(true);
    expect(h.get().flow?.step).toBe("closed");
    expect(h.sent).toEqual([]);
  });
});

describe("operator alerts off WhatsApp (patient.alert)", () => {
  const withAlerts = (
    charge: Charge,
    gateway: Partial<PaymentGateway> = {},
  ) => {
    const h = harness(charge, gateway);
    const alerts: [string, string, string | undefined][] = [];
    h.deps.alert = vi.fn(async (c: Charge, kind, planId) => {
      alerts.push([c.id, kind, planId]);
    });
    return { ...h, alerts };
  };

  it("operator notices are app alerts only; the patient still gets replies", async () => {
    const cases: [Charge, Partial<PaymentGateway>, PatientInputLike, string][] =
      [
        [at("phone"), {}, button(B.telSi), "payment_sent"],
        [
          at("phone"),
          {
            create: vi.fn(async () => ({
              status: "rejected" as const,
              reason: "cuenta",
            })),
          },
          button(B.telSi),
          "payment_failed",
        ],
        [
          at("method"),
          { createQr: vi.fn(async () => ({ status: "unknown" as const })) },
          button(B.qr),
          "payment_failed",
        ],
        [
          at("handoff"),
          {},
          text("¿puedo llevar a mi hija?"),
          "patient_message",
        ],
        [
          at("remind", { status: "verified" }),
          {},
          button(B.vengo),
          "attendance_confirmed",
        ],
      ];
    for (const [charge, gateway, input, kind] of cases) {
      const h = withAlerts(charge, gateway);
      await handlePatientMessage(h.deps, h.message(input));
      expect(h.alerts.map((a) => a[1])).toEqual([kind]);
      // El paciente sigue recibiendo su respuesta como siempre.
      expect(h.sent.length).toBeGreaterThan(0);
    }
  });

  it("a failing outbox never blocks the patient conversation", async () => {
    const h = harness(at("handoff"));
    h.deps.alert = vi.fn(async () => {
      throw new Error("outbox down");
    });
    await handlePatientMessage(h.deps, h.message(text("hola")));
    expect(h.sent.at(-1)).toMatchObject({
      text: expect.stringContaining("Ya le pasé"),
    });
  });

  it("a move with a plan alerts with its id and sends no WhatsApp «Sí» text from the flow", async () => {
    const h = withAlerts(
      at("reschedule", {
        status: "verified",
        flow: {
          step: "reschedule",
          updatedAt: now.toISOString(),
          slots: ["2026-12-14T09:00-06:00"],
        },
      }),
    );
    h.deps.proposeMove = vi.fn(async () => "abcdef0123456789-plan");
    await handlePatientMessage(h.deps, h.message(button("pac_slot_0")));
    expect(h.alerts).toEqual([
      [base.id, "move_requested", "abcdef0123456789-plan"],
    ]);
    expect(h.get().flow?.step).toBe("moving");
  });

  it("a move without a plan hands off instead of staying in `moving`", async () => {
    const h = withAlerts(
      at("reschedule", {
        status: "verified",
        flow: {
          step: "reschedule",
          updatedAt: now.toISOString(),
          slots: ["2026-12-14T09:00-06:00"],
        },
      }),
    );
    await handlePatientMessage(h.deps, h.message(button("pac_slot_0")));
    expect(h.get().flow?.step).toBe("handoff");
    expect(h.alerts).toEqual([[base.id, "move_requested", undefined]]);
  });
});

type PatientInputLike =
  | { kind: "button"; id: string }
  | { kind: "text"; text: string };

describe("releaseStaleMoves: a move that was not approved does not stay in `moving`", () => {
  const planFor = (over: Partial<PlanRecord> = {}): PlanRecord => ({
    id: `${base.id}-p`,
    operatorId: "op",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 2 * 3_600_000).toISOString(),
    source: "patient",
    steps: [
      {
        n: 1,
        kind: "move",
        chargeId: base.id,
        at: "2026-12-14T09:00-06:00",
        summary: "Mover",
      },
    ],
    pending: [1],
    approved: [],
    results: [],
    queued: [],
    ...over,
  });
  const run = async (
    charge: Charge,
    plans: PlanRecord[],
    at = new Date(now.getTime() + 60_000),
  ) => {
    const h = harness(charge);
    const alert = vi.fn(async () => {});
    const released = await releaseStaleMoves({
      ...h.deps,
      now: () => at,
      alert,
      plans: { listPlans: vi.fn(async () => plans) },
    });
    return { ...h, released, alert };
  };

  it("keeps a pending or approved plan waiting", async () => {
    for (const plan of [planFor(), planFor({ pending: [], approved: [1] })]) {
      const r = await run(at("moving", { status: "verified" }), [plan]);
      expect(r.released).toBe(0);
      expect(r.get().flow?.step).toBe("moving");
      expect(r.sent).toEqual([]);
    }
  });

  it("rejected: back to where it was and the patient is told clearly", async () => {
    const r = await run(at("moving", { status: "verified" }), [
      planFor({ pending: [], rejectedAt: now.toISOString() }),
    ]);
    expect(r.released).toBe(1);
    expect(r.get().flow?.step).toBe("paid");
    expect(r.sent.at(-1)).toMatchObject({
      text: expect.stringContaining("No se hizo el cambio"),
      buttons: [{ id: B.cambiar }],
    });
    expect(r.alert).toHaveBeenCalledWith(
      expect.objectContaining({ id: base.id }),
      "move_released",
    );
  });

  it("expired without an answer: an unpaid appointment goes back to the offer", async () => {
    const r = await run(
      at("moving"),
      [planFor()],
      new Date(now.getTime() + 2 * 3_600_000 + 1),
    );
    expect(r.get().flow?.step).toBe("offer");
    expect(r.sent.at(-1)).toMatchObject({
      text: expect.stringContaining("no se alcanzó a confirmar"),
      buttons: [{ id: B.pagar }, { id: B.cambiar }],
    });
  });

  it("no plan at all: released only after the plan would have expired", async () => {
    const early = await run(at("moving", { status: "verified" }), []);
    expect(early.released).toBe(0);
    const late = await run(
      at("moving", { status: "verified" }),
      [],
      new Date(now.getTime() + 3 * 3_600_000),
    );
    expect(late.released).toBe(1);
    // Un plan de otro cobro no cuenta.
    const other = await run(
      at("moving", { status: "verified" }),
      [
        planFor({
          steps: [
            {
              n: 1,
              kind: "move",
              chargeId: "otro",
              at: "2026-12-14T09:00-06:00",
              summary: "Mover",
            },
          ],
        }),
      ],
      new Date(now.getTime() + 3 * 3_600_000),
    );
    expect(other.released).toBe(1);
  });

  it("returns to the reminder when the patient asked from the day-before reminder", () => {
    expect(
      stepBeforeMove(
        at("moving", {
          status: "verified",
          flow: {
            step: "moving",
            updatedAt: now.toISOString(),
            confirmed: "reschedule",
          },
        }),
      ),
    ).toBe("remind");
    expect(stepBeforeMove(at("moving", { status: "verified" }))).toBe("paid");
    expect(stepBeforeMove(at("moving"))).toBe("offer");
  });
});

describe("moving with a connected calendar", () => {
  it("creates the new event and asks the operator to remove the old one", async () => {
    const h = harness(at("moving", { status: "verified" }));
    const reply = await moveAppointment(
      h.deps,
      { chargeId: base.id, at: "2026-12-12T10:00-06:00" },
      async () => "📅 Agendé la cita.",
    );
    expect(reply).toContain("Agendé");
    expect(reply).toContain("bórrala");
  });
});

describe("waiting after the charge did not go through", () => {
  it("tells the truth instead of «ya te mandé tu cobro», without charging again", async () => {
    for (const [status, words] of [
      ["expired", "venció"],
      ["rejected", "no salió"],
      ["unknown", "no salió"],
    ] as const) {
      const h = harness(at("waiting", { status, payMethod: "push" }));
      await handlePatientMessage(h.deps, h.message(text("¿ya?")));
      expect(h.sent.at(-1)).toMatchObject({
        text: expect.stringContaining(words),
      });
      expect(h.deps.gateway.create).not.toHaveBeenCalled();
    }
    const pending = harness(at("waiting", { status: "pending" }));
    await handlePatientMessage(pending.deps, pending.message(text("¿ya?")));
    expect(pending.sent.at(-1)).toMatchObject({
      text: expect.stringContaining("Ya te mandé"),
    });
  });
});
