import { describe, expect, it, vi } from "vitest";
import {
  appointmentDay,
  PATIENT_BUTTONS as B,
  businessTime,
  type Charge,
  decide,
  offerToPatient,
  type PatientSender,
  type PatientTemplate,
  type PatientWindow,
  type PaymentStore,
  sendConfirmation,
  WINDOW_CLOSED_REASON,
  WINDOW_CLOSED_TODAY_ONLY_REASON,
} from "./index.js";

// D25: plantillas con hora («hoy a las», «mañana a las»). Solo la que
// corresponde al día de la cita y la variable es solo la hora.

const NOW = new Date("2026-12-15T15:00:00.000Z"); // 9:00 en CDMX
const TODAY = "2026-12-15T17:00:00-06:00";
const TODAY_PAST = "2026-12-15T08:00:00-06:00";
const TOMORROW = "2026-12-16T10:30:00-06:00";
const LATER = "2026-12-18T10:00:00-06:00";
const closed: PatientWindow = { lastInbound: async () => null };

const charge = (appointmentAt: string, over: Partial<Charge> = {}): Charge => ({
  id: "abcdef0123456789",
  operatorId: "op",
  patient: {
    alias: "Sofía Ramos",
    phone: "5512345678",
    consent: true,
    reminders: true,
  },
  amountMinor: 50000,
  concept: "Clase",
  appointmentAt,
  createdAt: NOW.toISOString(),
  draftExpiresAt: NOW.toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: { step: "offer", updatedAt: NOW.toISOString() },
  ...over,
});

function sender(configured: PatientTemplate[]) {
  const templates: { name: string; params: string[]; buttons: string[] }[] = [];
  const send: PatientSender = {
    send: vi.fn(async () => {}),
    sendImage: vi.fn(async () => {}),
    hasTemplate: vi.fn((name: PatientTemplate) => configured.includes(name)),
    sendTemplate: vi.fn(async (_p, name, params, buttons) => {
      templates.push({ name, params, buttons });
      return true;
    }),
  };
  return { send, templates };
}

const offer = (configured: PatientTemplate[], at: string, now = NOW) => {
  const s = sender(configured);
  const result = offerToPatient(
    {
      send: s.send,
      clinic: async () => "Estudio Luna",
      simulated: false,
      now: () => now,
      window: closed,
    },
    charge(at),
  );
  return { result, ...s };
};

describe("D25 · día de la cita en la zona del negocio", () => {
  it("hoy (aún no pasa), mañana u otro", () => {
    expect(appointmentDay(TODAY, NOW)).toBe("today");
    expect(appointmentDay(TODAY_PAST, NOW)).toBe("other");
    expect(appointmentDay(TOMORROW, NOW)).toBe("tomorrow");
    expect(appointmentDay(LATER, NOW)).toBe("other");
    // 21:00 del 15 en CDMX ya es 16 en UTC: la cita de las 22:00 es hoy.
    const night = new Date("2026-12-16T03:00:00.000Z");
    expect(appointmentDay("2026-12-15T22:00:00-06:00", night)).toBe("today");
    expect(appointmentDay("2026-12-16T09:00:00-06:00", night)).toBe("tomorrow");
  });

  it("la hora sale sola, HH:MM en 24 h", () => {
    expect(businessTime(TODAY)).toBe("17:00");
    expect(businessTime("2026-12-16T15:05:00.000Z")).toBe("09:05");
  });
});

describe("D25 · invitación con la plantilla de citas de hoy", () => {
  it("cita de hoy, aún por venir: plantilla de hoy con nombre, negocio y hora", async () => {
    const o = offer(["apartarHoy"], TODAY);
    expect(await o.result).toBe(true);
    expect(o.templates).toEqual([
      {
        name: "apartarHoy",
        params: ["Sofía", "Estudio Luna", "17:00"],
        buttons: [B.pagar, B.cambiar],
      },
    ]);
  });

  it("cita de hoy que ya pasó, de mañana o sin la plantilla: nunca la de hoy", async () => {
    for (const [configured, at] of [
      [["apartarHoy"], TODAY_PAST],
      [["apartarHoy"], TOMORROW],
      [[], TODAY],
    ] as const) {
      const o = offer([...configured], at);
      expect(typeof (await o.result)).toBe("object");
      expect(o.templates).toHaveLength(0);
    }
  });

  it("el motivo no dice «aún no está aprobada» si hay una plantilla de hoy", async () => {
    expect(await offer(["apartarHoy"], TOMORROW).result).toEqual({
      reason: WINDOW_CLOSED_TODAY_ONLY_REASON,
    });
    expect(await offer([], TOMORROW).result).toEqual({
      reason: WINDOW_CLOSED_REASON,
    });
  });

  it("D35 · cita de hoy: la de hoy aunque `apartar` también esté configurada", async () => {
    const o = offer(["apartar", "apartarHoy"], TODAY);
    expect(await o.result).toBe(true);
    expect(o.templates).toEqual([
      {
        name: "apartarHoy",
        params: ["Sofía", "Estudio Luna", "17:00"],
        buttons: [B.pagar, B.cambiar],
      },
    ]);
  });

  it("D35 · cita de mañana u otro día: `apartar` con fecha completa y monto (4 variables)", async () => {
    for (const at of [TOMORROW, LATER]) {
      const o = offer(["apartar", "apartarHoy"], at);
      expect(await o.result).toBe(true);
      expect(o.templates[0]?.name).toBe("apartar");
      expect(o.templates[0]?.params).toHaveLength(4);
    }
  });

  it("D35 · cita de hoy con solo `apartar`: sale `apartar`", async () => {
    const o = offer(["apartar"], TODAY);
    expect(await o.result).toBe(true);
    expect(o.templates[0]?.name).toBe("apartar");
    expect(o.templates[0]?.params).toHaveLength(4);
  });

  it("D35 · solo asistencia (sin CLABE) no cambia: recordatorio de hoy o de mañana, nunca las de apartar", async () => {
    const all: PatientTemplate[] = [
      "apartar",
      "apartarHoy",
      "recordatorio",
      "recordatorioHoy",
    ];
    for (const [at, name] of [
      [TODAY, "recordatorioHoy"],
      [TOMORROW, "recordatorio"],
    ] as const) {
      const s = sender(all);
      expect(
        await offerToPatient(
          {
            send: s.send,
            clinic: async () => "Estudio Luna",
            simulated: false,
            now: () => NOW,
            window: closed,
          },
          charge(at, {
            flow: { step: "offer", updatedAt: "", attendanceOnly: true },
          }),
        ),
      ).toBe(true);
      expect(s.templates).toEqual([
        {
          name,
          params: ["Sofía", "Estudio Luna", businessTime(at)],
          buttons: [B.vengo, B.cambiar],
        },
      ]);
    }
  });

  it("los botones de la plantilla siguen el flujo: «Sí, confirmo» aparta, «Necesito reagendar» cambia", () => {
    expect(decide(charge(TODAY), { kind: "button", id: B.pagar })).toEqual({
      change: { step: "codi", amountMinor: 50000 },
      action: { kind: "none" },
    });
    expect(
      decide(charge(TODAY, { depositMinor: 20000, totalMinor: 50000 }), {
        kind: "button",
        id: B.pagar,
      }).change,
    ).toEqual({ step: "amount" });
    expect(decide(charge(TODAY), { kind: "button", id: B.cambiar })).toEqual({
      change: { step: "reschedule" },
      action: { kind: "slots" },
    });
  });
});

describe("D25 · recordatorios con hora", () => {
  const confirm = (configured: PatientTemplate[], at: string) => {
    const s = sender(configured);
    const store = {
      patients: vi.fn(async () => [charge(at).patient]),
      claimConfirmation: vi.fn(async () => true),
    } as unknown as PaymentStore;
    const result = sendConfirmation(
      {
        send: s.send,
        clinic: async () => "Estudio Luna",
        simulated: false,
        store,
        now: () => NOW,
        window: closed,
      },
      charge(at, { status: "verified", flow: { step: "paid", updatedAt: "" } }),
    );
    return { result, ...s };
  };

  it("día anterior: «mañana a las» con solo la hora", async () => {
    const c = confirm(["recordatorio", "recordatorioHoy"], TOMORROW);
    expect(await c.result).toBe(true);
    expect(c.templates).toEqual([
      {
        name: "recordatorio",
        params: ["Sofía", "Estudio Luna", "10:30"],
        buttons: [B.vengo, B.cambiar],
      },
    ]);
  });

  it("cita de hoy: nunca la de «mañana»; la de hoy si está configurada", async () => {
    const only = confirm(["recordatorio"], TODAY);
    expect(await only.result).toBe(false);
    expect(only.templates).toHaveLength(0);
    const today = confirm(["recordatorio", "recordatorioHoy"], TODAY);
    expect(await today.result).toBe(true);
    expect(today.templates[0]).toEqual({
      name: "recordatorioHoy",
      params: ["Sofía", "Estudio Luna", "17:00"],
      buttons: [B.vengo, B.cambiar],
    });
  });

  it("«Sí, confirmo» del recordatorio confirma; «Necesito reagendar» cambia", () => {
    const reminded = charge(TODAY, {
      status: "verified",
      flow: { step: "remind", updatedAt: "" },
    });
    expect(decide(reminded, { kind: "button", id: B.vengo })).toEqual({
      change: { step: "closed", confirmed: "yes" },
      action: { kind: "confirmed" },
    });
    expect(decide(reminded, { kind: "button", id: B.cambiar }).change).toEqual({
      step: "reschedule",
      confirmed: "reschedule",
    });
  });
});
