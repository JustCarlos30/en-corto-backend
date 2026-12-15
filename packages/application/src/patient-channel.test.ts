import { describe, expect, it, vi } from "vitest";
import {
  PATIENT_BUTTONS as B,
  type Charge,
  executeOperation,
  messageRecipient,
  moveAppointment,
  offerToPatient,
  type PatientSender,
  type PatientWindow,
  type PaymentStore,
  patientChannel,
  releaseStaleMoves,
  sendConfirmation,
  sendPaymentReminder,
  sendReceipt,
  skippedLogLine,
  WINDOW_CLOSED_FREE_ONLY_REASON,
  WINDOW_CLOSED_REASON,
  windowRemaining,
} from "./index.js";

// Una sola regla para todo lo que sale hacia un paciente: plantilla aprobada,
// si no mensaje libre dentro de la ventana de 24 h, si no nada y se dice por
// qué. La ventana desconocida cuenta como cerrada.

const now = new Date("2026-12-10T18:00:00Z");
const H = 3_600_000;
const ago = (ms: number): PatientWindow => ({
  lastInbound: async () => new Date(now.getTime() - ms),
});
const never: PatientWindow = { lastInbound: async () => null };
const broken: PatientWindow = {
  lastInbound: async () => {
    throw new Error("not authorized on db to execute command { find: … }");
  },
};
const clock = () => now;

const charge = (over: Partial<Charge> = {}): Charge => ({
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
  concept: "Consulta",
  appointmentAt: "2026-12-11T17:00-06:00",
  createdAt: now.toISOString(),
  draftExpiresAt: now.toISOString(),
  status: "verified",
  attendance: "scheduled",
  flow: { step: "paid", updatedAt: now.toISOString() },
  ...over,
});

type Name = "apartar" | "recordatorio";
function sender(templates: Partial<Record<Name, boolean>>) {
  const sent: { phone: string; text: string; buttons?: unknown }[] = [];
  const send: PatientSender = {
    send: vi.fn(async (phone, m) => {
      sent.push({ phone, ...m });
    }),
    sendImage: vi.fn(async () => {}),
    hasTemplate: vi.fn((name: Name) => Boolean(templates[name])),
    sendTemplate: vi.fn(async (_p: string, name: Name) =>
      Boolean(templates[name]),
    ),
  };
  return { send, sent };
}

describe("patientChannel: la decisión", () => {
  it("con plantilla aprobada: plantilla, sin leer la ventana", async () => {
    const lastInbound = vi.fn(async () => null);
    expect(
      await patientChannel({ window: { lastInbound }, now: clock }, "55", true),
    ).toEqual({ kind: "template" });
    expect(lastInbound).not.toHaveBeenCalled();
  });

  it("ventana abierta: mensaje libre con el tiempo que le queda", async () => {
    expect(
      await patientChannel({ window: ago(H), now: clock }, "5512345678", false),
    ).toEqual({ kind: "window", remainingMs: 23 * H });
  });

  it("a las 24 h exactas ya está cerrada; un milisegundo antes, abierta", async () => {
    expect(await windowRemaining(ago(24 * H), "5512345678", now)).toBe(0);
    expect(await windowRemaining(ago(24 * H - 1), "5512345678", now)).toBe(1);
  });

  it("cerrada sin plantilla: no se manda y el motivo es para la operadora", async () => {
    expect(
      await patientChannel(
        { window: ago(25 * H), now: clock },
        "5512345678",
        false,
      ),
    ).toEqual({
      kind: "none",
      code: "window_closed_no_template",
      reason: WINDOW_CLOSED_REASON,
    });
    // Aviso que solo existe como mensaje libre (comprobante, cambio de cita).
    expect(
      await patientChannel({ window: ago(25 * H), now: clock }, "5512345678"),
    ).toMatchObject({ kind: "none", reason: WINDOW_CLOSED_FREE_ONLY_REASON });
  });

  it("sin registro, con la lectura fallando o sin ventana configurada: cerrada", async () => {
    for (const window of [never, broken, undefined])
      expect(
        (
          await patientChannel(
            window ? { window, now: clock } : { now: clock },
            "5512345678",
            false,
          )
        ).kind,
      ).toBe("none");
  });

  it("una marca en el futuro no alarga la ventana más de 24 h", async () => {
    expect(await windowRemaining(ago(-5 * H), "5512345678", now)).toBe(24 * H);
  });

  it("el mensaje libre de la operadora usa la misma ventana", async () => {
    const store = {
      patients: async () => [charge().patient],
    } as unknown as PaymentStore;
    expect(
      await messageRecipient(
        { store, window: ago(24 * H), now: clock },
        "5512345678",
      ),
    ).toMatchObject({ reason: expect.stringContaining("está cerrada") });
    expect(
      await messageRecipient(
        { store, window: broken, now: clock },
        "5512345678",
      ),
    ).toMatchObject({ reason: expect.stringContaining("está cerrada") });
    expect(
      await messageRecipient(
        { store, window: ago(H), now: clock },
        "5512345678",
      ),
    ).toMatchObject({ patient: { alias: "Valeria Ruiz" } });
  });

  it("la línea de log no lleva datos del paciente", () => {
    expect(skippedLogLine("offer")).toBe(
      "Patient message skipped: reason=window_closed_no_template purpose=offer",
    );
  });
});

describe("invitación a apartar (offerToPatient)", () => {
  const offered = charge({
    status: "offered",
    depositMinor: 20000,
    flow: { step: "offer", updatedAt: now.toISOString() },
  });
  const deps = (
    s: ReturnType<typeof sender>,
    window?: PatientWindow,
    skipped = vi.fn(),
  ) => ({
    send: s.send,
    clinic: async () => "Consultorio",
    simulated: false,
    now: clock,
    skipped,
    ...(window ? { window } : {}),
  });

  it("con plantilla: sale la plantilla aunque la ventana esté abierta", async () => {
    const s = sender({ apartar: true });
    expect(await offerToPatient(deps(s, ago(H)), offered)).toBe(true);
    expect(s.send.sendTemplate).toHaveBeenCalledWith(
      "5512345678",
      "apartar",
      expect.any(Array),
      [B.pagar, B.cambiar],
    );
    expect(s.sent).toEqual([]);
  });

  it("sin plantilla y con ventana: el mismo mensaje con sus botones", async () => {
    const s = sender({});
    expect(await offerToPatient(deps(s, ago(H)), offered)).toBe(true);
    expect(s.send.sendTemplate).not.toHaveBeenCalled();
    expect(s.sent).toEqual([
      {
        phone: "5512345678",
        text: expect.stringMatching(
          /^Hola .*¿Confirmas tu cita en .*Para apartarla/s,
        ),
        buttons: [
          { id: B.pagar, title: "Confirmar y apartar" },
          { id: B.cambiar, title: "Necesito cambiar" },
        ],
      },
    ]);
  });

  it("sin plantilla ni ventana: no se intenta, se dice por qué y queda una línea de log", async () => {
    const s = sender({});
    const skipped = vi.fn();
    expect(
      await offerToPatient(deps(s, ago(30 * H), skipped), offered),
    ).toEqual({ reason: WINDOW_CLOSED_REASON });
    expect(s.send.send).not.toHaveBeenCalled();
    expect(s.send.sendTemplate).not.toHaveBeenCalled();
    expect(skipped).toHaveBeenCalledWith("offer");
  });

  it("WhatsApp no lo acepta: false", async () => {
    const s = sender({});
    vi.mocked(s.send.send).mockRejectedValueOnce(new Error("131047"));
    expect(await offerToPatient(deps(s, ago(H)), offered)).toBe(false);
  });

  it("Aprobar le dice a la operadora qué pasó y qué hacer", async () => {
    const s = sender({});
    const store = {
      get: vi.fn(async () => offered),
      patients: vi.fn(async () => [offered.patient]),
      offer: vi.fn(async () => offered),
      markOfferPending: vi.fn(async () => true),
    } as unknown as PaymentStore;
    const run = (window: PatientWindow) =>
      executeOperation({
        operation: { kind: "approve", ids: [offered.id] },
        task: {
          id: "t",
          operatorId: "op",
          command: "operacion",
          grantId: null,
        },
        store,
        gateway: { create: vi.fn(), get: vi.fn(async () => null) },
        allowed: async () => true,
        now: clock,
        simulated: false,
        offer: (c) => offerToPatient(deps(s, window), c),
      });
    expect(await run(never)).toBe(
      "⚠️ No le pude escribir a *Valeria Ruiz*: no te ha escrito en las últimas 24 horas y la plantilla aún no está aprobada. La invitación queda lista: le llegará en cuanto te escriba por WhatsApp. Pídele que te mande un mensaje al WhatsApp del negocio.",
    );
    // D24: la invitación queda pendiente en el cobro.
    expect(store.markOfferPending).toHaveBeenCalledWith(offered.id, true, now);
    expect(await run(ago(H))).toContain("📨 Le mandé a *Valeria Ruiz*");
  });
});

describe("recordatorio del día anterior (sendConfirmation)", () => {
  function setup(o: { recordatorio?: boolean; window?: PatientWindow }) {
    const s = sender({ recordatorio: o.recordatorio ?? false });
    const alert = vi.fn(async () => {});
    const skipped = vi.fn();
    const store = {
      patients: vi.fn(async () => [charge().patient]),
      claimConfirmation: vi.fn(async () => true),
    } as unknown as PaymentStore;
    const d = {
      send: s.send,
      clinic: async () => "Consultorio",
      simulated: false,
      store,
      now: clock,
      alert,
      skipped,
      ...(o.window ? { window: o.window } : {}),
    };
    return { ...s, alert, skipped, store, d };
  }

  it("con plantilla: plantilla con «Ahí estaré» / «Necesito cambiar»", async () => {
    const r = setup({ recordatorio: true });
    expect(await sendConfirmation(r.d, charge())).toBe(true);
    expect(r.send.sendTemplate).toHaveBeenCalledWith(
      "5512345678",
      "recordatorio",
      expect.any(Array),
      [B.vengo, B.cambiar],
    );
  });

  it("sin plantilla y con ventana: el mismo recordatorio como mensaje libre con los dos botones", async () => {
    const r = setup({ window: ago(2 * H) });
    expect(await sendConfirmation(r.d, charge())).toBe(true);
    expect(r.sent).toEqual([
      {
        phone: "5512345678",
        text: expect.stringContaining("Te recuerdo tu cita"),
        buttons: [
          { id: B.vengo, title: "Ahí estaré" },
          { id: B.cambiar, title: "Necesito cambiar" },
        ],
      },
    ]);
    expect(r.alert).not.toHaveBeenCalled();
  });

  it("sin plantilla ni ventana: no sale, se marca una sola vez y la operadora recibe el aviso", async () => {
    const r = setup({ window: never });
    expect(await sendConfirmation(r.d, charge())).toBe(false);
    expect(r.store.claimConfirmation).toHaveBeenCalledOnce();
    expect(r.send.send).not.toHaveBeenCalled();
    expect(r.alert).toHaveBeenCalledWith(
      expect.objectContaining({ id: charge().id }),
      "patient_unreachable",
      undefined,
    );
    expect(r.skipped).toHaveBeenCalledWith("confirmation");
  });

  it("sin consentimiento (BAJA) no se decide nada: no sale ni avisa", async () => {
    const r = setup({ window: ago(H) });
    vi.mocked(r.store.patients).mockResolvedValue([
      { ...charge().patient, consent: false },
    ]);
    expect(await sendConfirmation(r.d, charge())).toBe(false);
    expect(r.store.claimConfirmation).not.toHaveBeenCalled();
    expect(r.alert).not.toHaveBeenCalled();
  });
});

describe("recordatorio de pago que programó la operadora (sendPaymentReminder)", () => {
  const pending = charge({ status: "pending" });
  const run = (o: {
    template?: boolean;
    window?: PatientWindow;
    noSender?: boolean;
  }) => {
    const s = sender({});
    const template = vi.fn(async () => true);
    const alert = vi.fn(async () => {});
    const skipped = vi.fn();
    return {
      ...s,
      template,
      alert,
      skipped,
      result: sendPaymentReminder(
        {
          now: clock,
          alert,
          skipped,
          ...(o.template ? { template } : {}),
          ...(o.noSender ? {} : { send: s.send }),
          ...(o.window ? { window: o.window } : {}),
        },
        pending,
      ),
    };
  };

  it("con plantilla: la plantilla", async () => {
    const r = run({ template: true, window: ago(H) });
    expect(await r.result).toBe(true);
    expect(r.template).toHaveBeenCalledWith("5512345678");
    expect(r.sent).toEqual([]);
  });

  it("sin plantilla y con ventana: texto libre con el monto", async () => {
    const r = run({ window: ago(H) });
    expect(await r.result).toBe(true);
    expect(r.sent).toEqual([
      {
        phone: "5512345678",
        text: expect.stringContaining("pago pendiente de *$550.00*"),
      },
    ]);
  });

  it("sin plantilla y sin ventana (o sin mensajes libres): no sale y avisa", async () => {
    for (const o of [{ window: never }, { window: ago(H), noSender: true }]) {
      const r = run(o);
      expect(await r.result).toBe(false);
      expect(r.sent).toEqual([]);
      expect(r.alert).toHaveBeenCalledWith(
        pending,
        "patient_unreachable",
        undefined,
      );
      expect(r.skipped).toHaveBeenCalledWith("payment_reminder");
    }
  });
});

describe("comprobante y avisos de cambio: solo mensaje libre", () => {
  const store = (c: Charge) =>
    ({
      advanceFlow: vi.fn(async () => true),
      get: vi.fn(async () => c),
      reschedule: vi.fn(async (_id: string, at: string) => ({
        ...c,
        appointmentAt: at,
      })),
      movingFlows: vi.fn(async () => [c]),
    }) as unknown as PaymentStore;

  it("comprobante: con ventana sale; cerrada no se intenta y la operadora recibe el aviso", async () => {
    const c = charge({
      flow: { step: "waiting", updatedAt: now.toISOString() },
    });
    for (const [window, sends] of [
      [ago(H), 1],
      [never, 0],
    ] as const) {
      const s = sender({});
      const alert = vi.fn(async () => {});
      const skipped = vi.fn();
      await sendReceipt(
        {
          send: s.send,
          clinic: async () => "Consultorio",
          simulated: false,
          store: store(c),
          now: clock,
          window,
          alert,
          skipped,
        },
        c,
      );
      expect(s.sent).toHaveLength(sends);
      if (sends === 0) {
        expect(alert).toHaveBeenCalledWith(c, "patient_unreachable", undefined);
        expect(skipped).toHaveBeenCalledWith("receipt");
      } else expect(alert).not.toHaveBeenCalled();
    }
  });

  it("«Mover cita» del paciente: con la ventana cerrada se mueve, no se le escribe y el resultado lo dice", async () => {
    const s = sender({});
    const skipped = vi.fn();
    const reply = await moveAppointment(
      {
        send: s.send,
        store: store(charge()),
        now: clock,
        simulated: false,
        window: never,
        skipped,
      },
      { chargeId: charge().id, at: "2026-12-14T09:00-06:00" },
    );
    expect(reply).toContain("📅 Moví la cita de *Valeria Ruiz*");
    expect(reply).toContain(
      "⚠️ No le avisé: no te ha escrito en las últimas 24 horas. Avísale tú del nuevo horario.",
    );
    expect(s.send.send).not.toHaveBeenCalled();
    expect(skipped).toHaveBeenCalledWith("move");
  });

  it("«Mover cita» del paciente: si WhatsApp no lo acepta, el resultado no dice «le avisé»", async () => {
    const s = sender({});
    vi.mocked(s.send.send).mockRejectedValueOnce(new Error("rejected"));
    const reply = await moveAppointment(
      {
        send: s.send,
        store: store(charge()),
        now: clock,
        simulated: false,
        window: ago(H),
      },
      { chargeId: charge().id, at: "2026-12-14T09:00-06:00" },
    );
    expect(reply).not.toContain("y le avisé");
    expect(reply).toContain("WhatsApp no aceptó el mensaje");
  });

  it("cambio que venció: la cita se suelta igual, pero con la ventana cerrada no se le escribe", async () => {
    const c = charge({
      flow: {
        step: "moving",
        updatedAt: new Date(now.getTime() - 3 * H).toISOString(),
      },
    });
    const s = sender({});
    const skipped = vi.fn();
    const released = await releaseStaleMoves({
      send: s.send,
      clinic: async () => "Consultorio",
      simulated: false,
      store: store(c),
      now: clock,
      window: never,
      skipped,
    });
    expect(released).toBe(1);
    expect(s.send.send).not.toHaveBeenCalled();
    expect(skipped).toHaveBeenCalledWith("move_released");
  });
});

describe("Recordar (programar el recordatorio de pago)", () => {
  const run = (reminderDelivery?: "template" | "window" | "none") => {
    const scheduleReminder = vi.fn(async () => true);
    return {
      scheduleReminder,
      reply: executeOperation({
        operation: {
          kind: "remind",
          id: "abcdef0123456789",
          at: "2026-12-11T10:00:00-06:00",
        },
        task: {
          id: "t",
          operatorId: "op",
          command: "operacion",
          grantId: null,
        },
        store: {
          scheduleReminder,
          get: vi.fn(async () => charge({ status: "pending" })),
        } as unknown as PaymentStore,
        gateway: { create: vi.fn(), get: vi.fn(async () => null) },
        allowed: async () => true,
        now: clock,
        simulated: false,
        ...(reminderDelivery ? { reminderDelivery } : {}),
      }),
    };
  };

  it("con plantilla, igual que antes", async () => {
    expect(await run("template").reply).toBe(
      "Recordatorio programado. Solo se enviará si el cobro sigue pendiente y hay consentimiento.",
    );
  });

  it("sin plantilla pero con mensajes libres: se programa y dice cuándo saldrá", async () => {
    const r = run("window");
    expect(await r.reply).toContain(
      "saldrá como mensaje normal solo si el cliente te escribió en las 24 horas antes del envío",
    );
    expect(r.scheduleReminder).toHaveBeenCalledOnce();
  });

  it("sin plantilla ni mensajes libres: no se programa y lo dice", async () => {
    const r = run("none");
    expect(await r.reply).toMatch(/^⚠️ No programé el recordatorio/);
    expect(r.scheduleReminder).not.toHaveBeenCalled();
  });
});
