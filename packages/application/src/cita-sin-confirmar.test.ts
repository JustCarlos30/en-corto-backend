import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountSettings,
  type AssistantDeps,
  type Charge,
  deliverUnconfirmedAlerts,
  executeOperation,
  handlePatientMessage,
  type PatientFlowDeps,
  type PatientMessage,
  parseUnconfirmedIntent,
  pushContent,
  remindedToday,
  runPlanSteps,
  saveUnconfirmedHabit,
  UNCONFIRMED_CHOICES,
  UNCONFIRMED_CHOICES_REMINDED,
  UNCONFIRMED_OFFER_TEXT,
  type UnconfirmedAlertDeps,
  unconfirmedHabit,
  unconfirmedQuickReply,
} from "./index.js";
import { memoryAssistantStore, memoryPayments } from "./testing/memory.js";

// D30: cita sin confirmar. Oferta única a la profesional, un aviso y un solo
// recordatorio al cliente por cita, y sus respuestas sin pasar por el modelo.
// Reloj falso; datos inventados.

const HOUR = 3_600_000;
const MIN = 60_000;
/** 10:00 en la Ciudad de México. */
const T0 = Date.parse("2026-12-15T16:00:00Z");
/** La cita: hoy a las 17:00 (23:00 Z). */
const AT = "2026-12-15T17:00-06:00";
const AT_MS = Date.parse(AT);
const PHONE = "5512345678";
const patient = {
  alias: "Valeria Ruiz",
  phone: PHONE,
  consent: true,
  reminders: true,
};

const offered = (over: Partial<Charge> = {}): Charge => ({
  id: "abcdef0123456789",
  operatorId: "op",
  patient,
  amountMinor: 55000,
  concept: "Consulta",
  appointmentAt: AT,
  createdAt: new Date(T0 - HOUR).toISOString(),
  draftExpiresAt: new Date(T0).toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: { step: "offer", updatedAt: new Date(T0 - HOUR).toISOString() },
  ...over,
});

/** Cuentas en memoria con las mismas condiciones que Mongo. */
function memoryAccounts(settings: AccountSettings | null) {
  const account: Account | null = settings
    ? {
        operatorId: "op",
        phone: "",
        status: "activa",
        settings: { ...settings },
        createdAt: "",
      }
    : null;
  return {
    account,
    async get() {
      return account ? structuredClone(account) : null;
    },
    async claimUnconfirmedOffer(_id: string, now: Date) {
      const s = account?.settings;
      if (!s || s.unconfirmedOfferAt || s.unconfirmedAlertHours !== undefined)
        return false;
      s.unconfirmedOfferAt = now.toISOString();
      return true;
    },
    async setUnconfirmedAlert(_id: string, hours: 0 | 1 | 2 | 3) {
      if (!account) return false;
      account.settings = { ...account.settings, unconfirmedAlertHours: hours };
      return true;
    },
  };
}

function setup(
  o: {
    settings?: AccountSettings | null;
    window?: "open" | "closed";
    template?: boolean;
    charge?: Partial<Charge>;
    /** Último mensaje del cliente (ms); manda sobre `window`. */
    inbound?: number;
  } = {},
) {
  let now = T0;
  const store = memoryPayments([patient], [offered(o.charge)]);
  const accounts = memoryAccounts(
    o.settings === undefined ? { unconfirmedAlertHours: 2 } : o.settings,
  );
  const sent: PatientMessage[] = [];
  const templates: { params: string[]; buttons: string[] }[] = [];
  const said: string[] = [];
  const pushes: (false | undefined)[] = [];
  const agents: (string | undefined)[] = [];
  const notified: string[] = [];
  const deps = (): UnconfirmedAlertDeps & PatientFlowDeps => ({
    store,
    gateway: {
      create: vi.fn(),
      get: vi.fn(async () => null),
    } as unknown as PatientFlowDeps["gateway"],
    send: {
      send: vi.fn(async (_phone: string, m: PatientMessage) => {
        sent.push(m);
      }),
      sendImage: vi.fn(async () => {}),
      sendTemplate: vi.fn(
        async (_p: string, _n: string, params: string[], buttons: string[]) => {
          templates.push({ params, buttons });
          return true;
        },
      ),
      hasTemplate: (name) => Boolean(o.template) && name === "recordatorioHoy",
    },
    now: () => new Date(now),
    simulated: false,
    clinic: async () => "Consultorio Dra. López",
    window: {
      lastInbound: async () =>
        o.inbound !== undefined
          ? new Date(o.inbound)
          : o.window === "closed"
            ? new Date(now - 25 * HOUR)
            : new Date(now - MIN),
    },
    accounts,
    say: async (_op, text, push, agent) => {
      said.push(text);
      pushes.push(push);
      agents.push(agent);
    },
    notify: async (c) => {
      notified.push(c.id);
    },
  });
  let d = deps();
  return {
    store,
    accounts,
    sent,
    templates,
    said,
    pushes,
    agents,
    notified,
    at: (ms: number) => {
      now = ms;
    },
    tick: () => deliverUnconfirmedAlerts(d),
    /** El worker se reinicia: puertos nuevos, mismo Mongo. */
    restart: () => {
      d = deps();
    },
    deps: () => d,
    charge: () => store.charges[0] as Charge,
  };
}

describe("oferta del aviso (una vez por cuenta)", () => {
  it("se ofrece una sola vez, también tras reiniciar el worker", async () => {
    const s = setup({ settings: {} });
    expect(await s.tick()).toEqual({ offers: 1, alerts: 0, reminders: 0 });
    expect(s.said).toEqual([UNCONFIRMED_OFFER_TEXT]);
    expect(s.pushes).toEqual([undefined]);
    // La pregunta única no la firma nadie en particular (En Corto).
    expect(s.agents).toEqual([undefined]);
    expect(UNCONFIRMED_OFFER_TEXT).toContain(
      "¿Te gustaría que te avise cuando una cita no ha sido confirmada 2 horas antes de la hora, para liberar el espacio?",
    );
    expect(s.accounts.account?.settings?.unconfirmedOfferAt).toBe(
      new Date(T0).toISOString(),
    );
    await s.tick();
    s.restart();
    s.at(T0 + 3 * HOUR);
    await s.tick();
    expect(s.said).toHaveLength(1);
    // Sin decidir no hay avisos ni mensajes al cliente.
    s.at(AT_MS - 30 * MIN);
    await s.tick();
    expect(s.sent).toEqual([]);
    expect(s.notified).toEqual([]);
  });

  it("no se ofrece si ya decidió, sin cuenta propia ni sin cita en 24 h", async () => {
    const decided = setup({ settings: { unconfirmedAlertHours: 0 } });
    await decided.tick();
    expect(decided.said).toEqual([]);
    const fixed = setup({ settings: null });
    expect(await fixed.tick()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    expect(fixed.said).toEqual([]);
    const far = setup({
      settings: {},
      charge: { appointmentAt: "2026-12-17T17:00-06:00" },
    });
    await far.tick();
    expect(far.said).toEqual([]);
  });
});

describe("aviso de cita sin confirmar", () => {
  for (const hours of [1, 2, 3] as const)
    it(`con ${hours} h: nada antes, un aviso y un recordatorio a su hora`, async () => {
      const s = setup({ settings: { unconfirmedAlertHours: hours } });
      s.at(AT_MS - hours * HOUR - MIN);
      await s.tick();
      expect(s.sent).toEqual([]);
      expect(s.notified).toEqual([]);
      s.at(AT_MS - hours * HOUR);
      expect(await s.tick()).toEqual({ offers: 0, alerts: 1, reminders: 1 });
      expect(s.sent).toEqual([
        {
          text: "Hola Valeria 👋 Tu cita en Consultorio Dra. López de hoy a las 17:00 sigue sin confirmar. ¿Confirmas tu asistencia?",
          buttons: [
            { id: "pac_pagar", title: "Sí, confirmo" },
            { id: "pac_cambiar", title: "Necesito cambiar" },
          ],
        },
      ]);
      expect(s.notified).toEqual(["abcdef0123456789"]);
      // El mensaje del chat va sin push (ya lo manda el aviso).
      expect(s.pushes).toEqual([false]);
      // D38: el aviso lo firma El Recordatorio.
      expect(s.agents).toEqual(["recordatorio"]);
      expect(s.said).toEqual([
        "⏰ Valeria Ruiz no ha confirmado su cita de hoy a las 17:00. Le mandé un recordatorio por WhatsApp para que confirme.\n¿Liberas el espacio o la dejas así? Respóndeme «libera el espacio» o «déjala así».",
      ]);
      expect(s.charge().flow?.unconfirmed).toEqual({
        appointmentAt: AT,
        alertedAt: new Date(AT_MS - hours * HOUR).toISOString(),
        remindedAt: new Date(AT_MS - hours * HOUR).toISOString(),
        client: "window",
      });
      // Siguientes ciclos y un reinicio: nada más.
      s.at(AT_MS - 10 * MIN);
      await s.tick();
      s.restart();
      await s.tick();
      expect(s.sent).toHaveLength(1);
      expect(s.notified).toHaveLength(1);
      expect(s.said).toHaveLength(1);
    });

  it("un reinicio entre el reclamo y el envío no lo repite", async () => {
    const s = setup();
    s.at(AT_MS - 2 * HOUR);
    // Otro worker ya reclamó esta cita (y se cayó antes de mandar).
    await s.store.claimUnconfirmed?.(
      "abcdef0123456789",
      {
        appointmentAt: AT,
        alertedAt: new Date(AT_MS - 2 * HOUR).toISOString(),
        client: "window",
      },
      new Date(AT_MS - 2 * HOUR),
    );
    s.restart();
    expect(await s.tick()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    expect(s.sent).toEqual([]);
  });

  it("nada si confirmó, pagó, se canceló, pidió cambio o ya pasó la cita", async () => {
    const cases: Partial<Charge>[] = [
      // Tocó «Confirmar y apartar»: ya está eligiendo cómo pagar.
      { flow: { step: "amount", updatedAt: new Date(T0).toISOString() } },
      { status: "pending", flow: { step: "waiting", updatedAt: "" } },
      { status: "verified", flow: { step: "paid", updatedAt: "" } },
      { status: "cancelled", attendance: "cancelled" },
      { flow: { step: "reschedule", updatedAt: "" } },
      { flow: { step: "moving", updatedAt: "" } },
      { appointmentAt: "2026-12-15T13:00-06:00" },
    ];
    for (const charge of cases) {
      const s = setup({ charge });
      s.at(AT_MS - HOUR);
      await s.tick();
      expect(s.sent, JSON.stringify(charge)).toEqual([]);
      expect(s.notified, JSON.stringify(charge)).toEqual([]);
    }
  });

  it("confirmar antes de la hora del aviso: no hay aviso", async () => {
    const s = setup();
    s.at(AT_MS - 3 * HOUR);
    await handlePatientMessage(s.deps() as PatientFlowDeps, {
      id: "m1",
      businessId: "b",
      phone: PHONE,
      input: { kind: "button", id: "pac_pagar" },
      receivedAt: new Date(AT_MS - 3 * HOUR).toISOString(),
    });
    expect(s.charge().flow?.step).toBe("codi");
    s.sent.length = 0;
    s.at(AT_MS - 2 * HOUR);
    await s.tick();
    expect(s.sent).toEqual([]);
    expect(s.notified).toEqual([]);
  });

  it("una cita movida cuenta desde su hora nueva, una sola vez", async () => {
    const s = setup();
    s.at(AT_MS - 2 * HOUR);
    await s.tick();
    expect(s.notified).toHaveLength(1);
    // La profesional la mueve a mañana a las 12:00 (sigue sin confirmar).
    const later = "2026-12-16T12:00-06:00";
    s.charge().appointmentAt = later;
    s.at(AT_MS - HOUR);
    await s.tick();
    expect(s.notified).toHaveLength(1);
    s.at(Date.parse(later) - 2 * HOUR);
    await s.tick();
    expect(s.notified).toHaveLength(2);
    expect(s.said[1]).toContain("no ha confirmado su cita de hoy a las 12:00");
  });

  it("cita de madrugada (mañana): sin la plantilla de hoy y con la fecha", async () => {
    const early = "2026-12-16T01:00-06:00";
    const s = setup({
      settings: { unconfirmedAlertHours: 3 },
      template: true,
      charge: { appointmentAt: early },
    });
    s.at(Date.parse(early) - 3 * HOUR);
    await s.tick();
    expect(s.templates).toEqual([]);
    expect(s.sent[0]?.text).toContain("Tu cita en Consultorio Dra. López del ");
    expect(s.said[0]).toContain("no ha confirmado su cita del ");
  });

  it("ventana cerrada y sin plantilla: no se le escribe, a ella sí se le avisa", async () => {
    const s = setup({ window: "closed" });
    s.at(AT_MS - 2 * HOUR);
    expect(await s.tick()).toEqual({ offers: 0, alerts: 1, reminders: 0 });
    expect(s.sent).toEqual([]);
    expect(s.templates).toEqual([]);
    expect(s.notified).toHaveLength(1);
    expect(s.said[0]).toContain(
      "No le escribí: no te ha escrito en las últimas 24 horas",
    );
    expect(s.charge().flow?.unconfirmed?.client).toBe("no_channel");
    expect(s.charge().flow?.unconfirmed?.remindedAt).toBeUndefined();
    // Sin recordatorio, «recuérdale» sí es una opción (D35).
    expect(s.said[0]?.endsWith(`\n${UNCONFIRMED_CHOICES}`)).toBe(true);
  });

  it("con la plantilla de hoy sale aunque la ventana esté cerrada", async () => {
    const s = setup({ window: "closed", template: true });
    s.at(AT_MS - 2 * HOUR);
    await s.tick();
    expect(s.sent).toEqual([]);
    expect(s.templates).toEqual([
      {
        params: ["Valeria", "Consultorio Dra. López", "17:00"],
        buttons: ["pac_pagar", "pac_cambiar"],
      },
    ]);
    expect(s.charge().flow?.unconfirmed?.client).toBe("template");
  });

  it("un solo recordatorio: si hoy ya le reenviaron la invitación, no otro", async () => {
    const s = setup({
      charge: {
        flow: {
          step: "offer",
          updatedAt: new Date(T0).toISOString(),
          reofferedAt: new Date(T0).toISOString(),
        },
      },
    });
    s.at(AT_MS - 2 * HOUR);
    await s.tick();
    expect(s.sent).toEqual([]);
    expect(s.notified).toHaveLength(1);
    expect(s.said[0]).toContain(
      "No le escribí otra vez: hoy ya recibió un recordatorio.",
    );
    // Uno de ayer no cuenta para hoy.
    const yesterday = setup({
      charge: {
        flow: {
          step: "offer",
          updatedAt: "",
          reofferedAt: new Date(T0 - 24 * HOUR).toISOString(),
        },
      },
    });
    yesterday.at(AT_MS - 2 * HOUR);
    await yesterday.tick();
    expect(yesterday.sent).toHaveLength(1);
  });

  it("remindedToday lee la invitación reenviada, los avisos CoDi y el recordatorio de pago", () => {
    const now = new Date(T0);
    const today = new Date(T0 - HOUR).toISOString();
    expect(remindedToday(offered(), now)).toBe(false);
    expect(
      remindedToday(
        offered({ flow: { step: "offer", updatedAt: "", reofferedAt: today } }),
        now,
      ),
    ).toBe(true);
    expect(
      remindedToday(
        offered({
          flow: { step: "waiting", updatedAt: "", codi: { nudgedAt: today } },
        }),
        now,
      ),
    ).toBe(true);
    expect(
      remindedToday(
        offered({ reminderAt: today, reminderState: "accepted" }),
        now,
      ),
    ).toBe(true);
    // Programado y aún sin salir: no cuenta.
    expect(
      remindedToday(
        offered({ reminderAt: today, reminderState: "queued" }),
        now,
      ),
    ).toBe(false);
  });

  it("invitación pendiente o sin permiso: no se le escribe", async () => {
    const pending = setup({
      charge: { flow: { step: "offer", updatedAt: "", offerPending: true } },
    });
    pending.at(AT_MS - 2 * HOUR);
    await pending.tick();
    expect(pending.sent).toEqual([]);
    expect(pending.notified).toHaveLength(1);
    const optOut = setup();
    await optOut.store.optOut(PHONE, new Date(T0));
    optOut.at(AT_MS - 2 * HOUR);
    await optOut.tick();
    expect(optOut.sent).toEqual([]);
    expect(optOut.said[0]).toContain("no tiene permiso");
  });

  it("el push dice quién y a qué hora", () => {
    const content = pushContent({
      id: "1",
      businessId: "b",
      operatorId: "op",
      type: "patient.alert",
      at: new Date(T0).toISOString(),
      data: {
        chargeId: "abcdef0123456789",
        kind: "appointment_unconfirmed",
        alias: "Valeria Ruiz",
        appointmentAt: AT,
      },
    });
    expect(content).toMatchObject({
      title: "Cita sin confirmar",
      body: "Valeria Ruiz no ha confirmado su cita de las 17:00. ¿Liberas el espacio o la dejas así?",
      data: { type: "patient.alert", kind: "appointment_unconfirmed" },
    });
    // Su mensaje en el chat llega por SSE, sin un segundo push.
    expect(
      pushContent({
        id: "2",
        businessId: "b",
        operatorId: "op",
        type: "chat.message",
        at: new Date(T0).toISOString(),
        data: { messageId: "000000000001", role: "asistente", push: false },
      }),
    ).toBeNull();
  });
});

describe("D35 · el aviso no se encima a una invitación recién entregada", () => {
  /** Invitación entregada en `ms`. */
  const deliveredAt = (ms: number): Partial<Charge> => ({
    flow: {
      step: "offer",
      updatedAt: new Date(ms).toISOString(),
      offeredAt: new Date(ms).toISOString(),
    },
  });

  it("la cita de hoy aprobada 21 min antes: 20 s después no sale nada, ni después", async () => {
    // Lo que pasó: aviso a 2 h, cita en 21 min, plantilla de hoy aprobada.
    const sentAt = AT_MS - 21 * MIN;
    const s = setup({
      window: "closed",
      template: true,
      charge: deliveredAt(sentAt),
    });
    s.at(sentAt + 20_000);
    expect(await s.tick()).toEqual({ offers: 0, alerts: 0, reminders: 0 });
    expect(s.said).toEqual([]);
    expect(s.notified).toEqual([]);
    expect(s.templates).toEqual([]);
    expect(s.sent).toEqual([]);
    // Sin marca: no quedó como avisada.
    expect(s.charge().flow?.unconfirmed).toBeUndefined();
    // Los ciclos siguientes hasta la cita (nunca se cumplen los 30 min) y
    // después: nada.
    for (const t of [
      AT_MS - 10 * MIN,
      AT_MS - MIN,
      AT_MS + MIN,
      sentAt + 31 * MIN,
    ]) {
      s.at(t);
      await s.tick();
    }
    expect(s.said).toEqual([]);
    expect(s.notified).toEqual([]);
    expect(s.templates).toEqual([]);
    expect(s.charge().flow?.unconfirmed).toBeUndefined();
  });

  it("espera los 30 min y luego avisa una vez, con un solo recordatorio", async () => {
    const sentAt = AT_MS - 2 * HOUR;
    const s = setup({
      window: "closed",
      template: true,
      charge: deliveredAt(sentAt),
    });
    s.at(sentAt + 20_000);
    await s.tick();
    s.at(sentAt + 29 * MIN);
    await s.tick();
    expect(s.notified).toEqual([]);
    expect(s.templates).toEqual([]);
    s.at(sentAt + 30 * MIN);
    expect(await s.tick()).toEqual({ offers: 0, alerts: 1, reminders: 1 });
    expect(s.templates).toHaveLength(1);
    expect(s.notified).toHaveLength(1);
    expect(s.said).toEqual([
      `⏰ Valeria Ruiz no ha confirmado su cita de hoy a las 17:00. Le mandé un recordatorio por WhatsApp para que confirme.\n${UNCONFIRMED_CHOICES_REMINDED}`,
    ]);
    // Ya le llegó un recordatorio: no se le ofrece «recuérdale».
    expect(s.said[0]).not.toContain("recuérdale");
    expect(s.charge().flow?.unconfirmed?.client).toBe("template");
    s.at(sentAt + 60 * MIN);
    await s.tick();
    expect(s.templates).toHaveLength(1);
    expect(s.said).toHaveLength(1);
  });

  it("invitación de hace más de 30 min y sin respuesta: el recordatorio sale", async () => {
    const s = setup({
      // Escribió antes de la invitación (ventana abierta), no después.
      inbound: AT_MS - 4 * HOUR,
      charge: deliveredAt(AT_MS - 3 * HOUR),
    });
    s.at(AT_MS - 2 * HOUR);
    expect(await s.tick()).toEqual({ offers: 0, alerts: 1, reminders: 1 });
    expect(s.sent).toHaveLength(1);
    expect(s.charge().flow?.unconfirmed?.client).toBe("window");
  });

  it("si ya contestó después de la invitación: a ella sí, al cliente no, y no se reintenta", async () => {
    const s = setup({
      inbound: AT_MS - 150 * MIN,
      charge: deliveredAt(AT_MS - 3 * HOUR),
    });
    s.at(AT_MS - 2 * HOUR);
    expect(await s.tick()).toEqual({ offers: 0, alerts: 1, reminders: 0 });
    expect(s.sent).toEqual([]);
    expect(s.templates).toEqual([]);
    expect(s.notified).toHaveLength(1);
    expect(s.said[0]).toContain("ya contestó después de su invitación");
    expect(s.said[0]?.endsWith(`\n${UNCONFIRMED_CHOICES}`)).toBe(true);
    expect(s.charge().flow?.unconfirmed).toEqual({
      appointmentAt: AT,
      alertedAt: new Date(AT_MS - 2 * HOUR).toISOString(),
      client: "client_replied",
    });
    s.at(AT_MS - HOUR);
    s.restart();
    await s.tick();
    expect(s.sent).toEqual([]);
    expect(s.notified).toHaveLength(1);
  });

  it("aprobar la cita deja la hora en que le llegó la invitación", async () => {
    const draft = (): Charge => {
      const { flow: _flow, ...c } = offered({
        status: "draft",
        draftExpiresAt: new Date(AT_MS).toISOString(),
      });
      return c;
    };
    const now = new Date(AT_MS - 21 * MIN);
    const store = memoryPayments([patient], [draft()]);
    await executeOperation({
      operation: { kind: "approve", ids: ["abcdef0123456789"] },
      task: { id: "t", operatorId: "op", command: "operacion", grantId: "g" },
      store,
      gateway: { create: vi.fn(), get: vi.fn() } as never,
      allowed: async () => true,
      now: () => now,
      simulated: false,
      offer: async () => true,
    });
    expect(store.charges[0]?.flow?.offeredAt).toBe(now.toISOString());
    // Si no salió (queda pendiente), no hay hora de entrega.
    const pending = memoryPayments([patient], [draft()]);
    await executeOperation({
      operation: { kind: "approve", ids: ["abcdef0123456789"] },
      task: { id: "t", operatorId: "op", command: "operacion", grantId: "g" },
      store: pending,
      gateway: { create: vi.fn(), get: vi.fn() } as never,
      allowed: async () => true,
      now: () => now,
      simulated: false,
      offer: async () => ({ reason: "ventana cerrada" }),
    });
    expect(pending.charges[0]?.flow?.offeredAt).toBeUndefined();
    expect(pending.charges[0]?.flow?.offerPending).toBe(true);
  });
});

describe("respuestas de la profesional (sin modelo)", () => {
  const open = { offerOpen: true, context: true };
  const closed = { offerOpen: false, context: false };

  it("recién preguntado, «Sí», «No» o las horas a secas contestan la pregunta", () => {
    const fresh = { ...open, offerFresh: true };
    for (const yes of ["Si", "Sí", "sí, claro", "Va", "dale", "ok gracias"])
      expect(parseUnconfirmedIntent(yes, fresh)).toEqual({
        kind: "setting",
        hours: 2,
      });
    for (const no of ["No", "no gracias", "mejor no", "por ahora no"])
      expect(parseUnconfirmedIntent(no, fresh)).toEqual({
        kind: "setting",
        hours: 0,
      });
    expect(parseUnconfirmedIntent("3 horas antes", fresh)).toEqual({
      kind: "setting",
      hours: 3,
    });
    expect(parseUnconfirmedIntent("sí, una hora", fresh)).toEqual({
      kind: "setting",
      hours: 1,
    });
    expect(parseUnconfirmedIntent("5 horas", fresh)).toEqual({
      kind: "setting_invalid",
    });
    // Ya pasó el rato, o nunca se le preguntó: un «sí» suelto no es de aquí.
    expect(parseUnconfirmedIntent("Si", open)).toBeNull();
    expect(
      parseUnconfirmedIntent("Si", { ...closed, offerFresh: true }),
    ).toBeNull();
    // Otra cosa, aunque esté recién preguntado, la lee el modelo.
    expect(parseUnconfirmedIntent("sí, cóbrale a Juan", fresh)).toBeNull();
  });

  it("lee sí, no y horas", () => {
    expect(parseUnconfirmedIntent("Sí, avísame", open)).toEqual({
      kind: "setting",
      hours: 2,
    });
    expect(parseUnconfirmedIntent("¡Sí! avísame 3 horas antes", open)).toEqual({
      kind: "setting",
      hours: 3,
    });
    expect(parseUnconfirmedIntent("No por ahora", open)).toEqual({
      kind: "setting",
      hours: 0,
    });
    expect(
      parseUnconfirmedIntent("avísame 1 hora antes si no confirman", closed),
    ).toEqual({ kind: "setting", hours: 1 });
    expect(
      parseUnconfirmedIntent("avísame dos horas antes si no confirman", closed),
    ).toEqual({ kind: "setting", hours: 2 });
    expect(
      parseUnconfirmedIntent("ya no me avises de citas sin confirmar", closed),
    ).toEqual({ kind: "setting", hours: 0 });
    expect(
      parseUnconfirmedIntent("avísame 5 horas antes si no confirman", closed),
    ).toEqual({ kind: "setting_invalid" });
    // Frases sueltas no se roban otra conversación.
    expect(parseUnconfirmedIntent("sí", open)).toBeNull();
    expect(parseUnconfirmedIntent("No por ahora", closed)).toBeNull();
    expect(parseUnconfirmedIntent("avísame 2 horas antes", closed)).toBeNull();
    expect(parseUnconfirmedIntent("cobra a Ana 500 mañana", open)).toBeNull();
  });

  it("lee recuérdale, libera el espacio y déjala así", () => {
    expect(parseUnconfirmedIntent("Recuérdale", closed)).toEqual({
      kind: "choice",
      choice: "remind",
    });
    expect(parseUnconfirmedIntent("sí, recuérdale a Valeria", closed)).toEqual({
      kind: "choice",
      choice: "remind",
      name: "valeria",
    });
    expect(parseUnconfirmedIntent("Libera el espacio", closed)).toEqual({
      kind: "choice",
      choice: "free",
    });
    expect(parseUnconfirmedIntent("déjala así", closed)).toEqual({
      kind: "choice",
      choice: "keep",
    });
    expect(
      parseUnconfirmedIntent(
        "recuérdale a Ana que traiga sus estudios",
        closed,
      ),
    ).toBeNull();
  });

  it("el hecho aprobado deja el ajuste de la cuenta", async () => {
    expect(
      unconfirmedHabit(
        "Citas sin confirmar",
        "avisarme 3 h antes si una cita sigue sin confirmar",
      ),
    ).toBe(3);
    expect(
      unconfirmedHabit(
        "Citas sin confirmar",
        "no avisarme de citas sin confirmar",
      ),
    ).toBe(0);
    expect(unconfirmedHabit("Consulta", "cuesta 500 pesos")).toBeNull();
    const accounts = memoryAccounts({});
    expect(await saveUnconfirmedHabit(accounts, "op", 2, new Date(T0))).toBe(
      "Desde ahora te aviso cuando una cita siga sin confirmar 2 h antes.",
    );
    expect(accounts.account?.settings?.unconfirmedAlertHours).toBe(2);
  });

  function chat(settings: AccountSettings | null, charges: Charge[] = []) {
    const store = memoryPayments([patient], charges);
    const assistant = memoryAssistantStore();
    let n = 0;
    const deps = (): AssistantDeps => ({
      task: {
        id: `t${++n}`,
        operatorId: "op",
        command: "operacion",
        grantId: null,
      },
      store,
      assistant,
      gateway: {} as AssistantDeps["gateway"],
      allowed: async () => true,
      now: () => new Date(AT_MS - 2 * HOUR + 5 * MIN),
      simulated: false,
    });
    const reply = (text: string, d = deps()) =>
      unconfirmedQuickReply({ ...d, settings: async () => settings }, text);
    return { store, assistant, deps, reply };
  }

  it("«Sí, avísame» propone el Recuerda y al aprobarlo queda en 2 h", async () => {
    const c = chat({ unconfirmedOfferAt: new Date(T0).toISOString() });
    const text = await c.reply("Sí, avísame");
    expect(text).toContain("2 horas antes, te aviso");
    const [plan] = c.assistant.plans;
    expect(plan?.steps).toEqual([
      expect.objectContaining({
        kind: "remember",
        subject: "Citas sin confirmar",
        fact: "avisarme 2 h antes si una cita sigue sin confirmar",
      }),
    ]);
    const setUnconfirmedAlert = vi.fn(async () => "Desde ahora te aviso…");
    const [result] = await runPlanSteps(
      { ...c.deps(), setUnconfirmedAlert },
      plan?.steps ?? [],
    );
    expect(setUnconfirmedAlert).toHaveBeenCalledWith(2, "op");
    expect(result?.state).toBe("done");
  });

  it("«No por ahora» lo deja apagado; horas fuera de 1–3 no proponen nada", async () => {
    const c = chat({ unconfirmedOfferAt: new Date(T0).toISOString() });
    await c.reply("No por ahora");
    expect(c.assistant.plans[0]?.steps[0]).toMatchObject({
      fact: "no avisarme de citas sin confirmar",
    });
    expect(await c.reply("avísame 6 horas antes si no confirman")).toBe(
      "Puedo avisarte 1, 2 o 3 horas antes. ¿Cuántas prefieres?",
    );
    expect(c.assistant.plans).toHaveLength(1);
    // Algo que no es para este aviso sigue al modelo.
    expect(await c.reply("¿quién viene hoy?")).toBeNull();
  });

  const alerted = () =>
    offered({
      flow: {
        step: "offer",
        updatedAt: "",
        unconfirmed: {
          appointmentAt: AT,
          alertedAt: new Date(AT_MS - 2 * HOUR).toISOString(),
          client: "window",
          remindedAt: new Date(AT_MS - 2 * HOUR).toISOString(),
        },
      },
    });

  it("«recuérdale» propone Recordar de esa cita; al aprobar sale y cuenta", async () => {
    const c = chat({ unconfirmedAlertHours: 2 }, [alerted()]);
    const text = await c.reply("Recuérdale");
    expect(text).toContain("le reenvío a Valeria Ruiz la invitación");
    const steps = c.assistant.plans[0]?.steps ?? [];
    expect(steps).toEqual([
      expect.objectContaining({ kind: "remind", id: "abcdef0123456789" }),
    ]);
    const offer = vi.fn(async () => true);
    await runPlanSteps({ ...c.deps(), offer }, steps);
    expect(offer).toHaveBeenCalledTimes(1);
    expect(c.store.charges[0]?.flow?.reofferedAt).toBe(
      new Date(AT_MS - 2 * HOUR + 5 * MIN).toISOString(),
    );
    // También cuenta como invitación entregada (D35).
    expect(c.store.charges[0]?.flow?.offeredAt).toBe(
      new Date(AT_MS - 2 * HOUR + 5 * MIN).toISOString(),
    );
  });

  it("«libera el espacio» propone Cancelar y pide borrar el calendario a mano", async () => {
    const c = chat({ unconfirmedAlertHours: 2 }, [alerted()]);
    const text = await c.reply("Libera el espacio");
    expect(text).toContain("bórrala tú");
    expect(c.assistant.plans[0]?.steps).toEqual([
      expect.objectContaining({ kind: "cancel", chargeId: "abcdef0123456789" }),
    ]);
    await runPlanSteps(c.deps(), c.assistant.plans[0]?.steps ?? []);
    expect(c.store.charges[0]?.status).toBe("cancelled");
  });

  it("«déjala así» no hace nada; sin cita avisada, decide el modelo", async () => {
    const c = chat({ unconfirmedAlertHours: 2 }, [alerted()]);
    expect(await c.reply("déjala así")).toBe(
      "Va, dejo así la cita de Valeria Ruiz de hoy a las 17:00. No le mando nada más.",
    );
    expect(c.assistant.plans).toEqual([]);
    const none = chat({ unconfirmedAlertHours: 2 }, [offered()]);
    expect(await none.reply("Recuérdale")).toBeNull();
  });
});
