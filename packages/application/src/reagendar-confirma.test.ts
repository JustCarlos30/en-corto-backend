import { describe, expect, it } from "vitest";
import {
  PATIENT_BUTTONS as B,
  type Charge,
  decide,
  movedMessage,
} from "./index.js";
import { memoryPayments } from "./testing/memory.js";

// D39: elegir horario al reagendar confirma la cita, y el aviso de «tu cita
// quedó» ofrece apartarla de una vez. Reloj falso; datos inventados.

const NOW = new Date("2026-12-16T17:30:00Z");
const NEW_AT = "2026-12-17T11:00-06:00";
const charge = (over: Partial<Charge> = {}): Charge => ({
  id: "abcdef0123456789",
  operatorId: "op",
  patient: {
    alias: "Juan Pérez",
    phone: "5512345678",
    consent: true,
    reminders: true,
  },
  amountMinor: 15000,
  concept: "Consulta",
  appointmentAt: "2026-12-16T13:00-06:00",
  createdAt: NOW.toISOString(),
  draftExpiresAt: NOW.toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: { step: "moving", updatedAt: NOW.toISOString() },
  ...over,
});

describe("reagendar confirma la cita (D39)", () => {
  it("sin pagar: queda confirmada y ya no cuenta como «sin confirmar»", async () => {
    const store = memoryPayments([], [charge()]);
    const moved = await store.reschedule("abcdef0123456789", NEW_AT, NOW);
    expect(moved?.flow).toMatchObject({ step: "offer", confirmed: "yes" });
    expect(await store.unconfirmedDue?.(NOW)).toEqual([]);
    expect(
      await store.claimUnconfirmed?.(
        "abcdef0123456789",
        {
          appointmentAt: NEW_AT,
          alertedAt: NOW.toISOString(),
          client: "no_channel",
        },
        NOW,
      ),
    ).toBe(false);
  });

  it("pagada: no cambia, sigue esperando su recordatorio", async () => {
    const store = memoryPayments([], [charge({ status: "verified" })]);
    const moved = await store.reschedule("abcdef0123456789", NEW_AT, NOW);
    expect(moved?.flow?.step).toBe("paid");
    expect(moved?.flow?.confirmed).toBeUndefined();
    expect(moved?.flow?.reminded).toBe(false);
  });

  it("el aviso ofrece apartar de una vez, y el botón sigue al pago", () => {
    const c = charge({
      appointmentAt: NEW_AT,
      flow: { step: "offer", updatedAt: "", confirmed: "yes" },
    });
    const m = movedMessage(c, "jue 17 de dic, 11:00");
    expect(m.text).toContain("tu cita quedó el *jue 17 de dic, 11:00*");
    expect(m.text).toContain("$150.00");
    expect(m.text).toContain("así queda confirmada");
    expect(m.buttons).toEqual([{ id: B.pagar, title: "Apartar ahora" }]);
    expect(decide(c, { kind: "button", id: B.pagar }).change).toMatchObject({
      step: "codi",
    });
  });

  it("sin nada que cobrar (pagada o solo asistencia): solo el aviso", () => {
    const paid = movedMessage(
      charge({ status: "verified", flow: { step: "paid", updatedAt: "" } }),
      "jue 17 de dic, 11:00",
    );
    expect(paid.buttons).toBeUndefined();
    expect(paid.text).not.toContain("CoDi");
    const only = movedMessage(
      charge({ flow: { step: "offer", updatedAt: "", attendanceOnly: true } }),
      "jue 17 de dic, 11:00",
    );
    expect(only.buttons).toBeUndefined();
  });
});
