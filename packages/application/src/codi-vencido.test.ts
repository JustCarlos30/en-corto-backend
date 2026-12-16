import { describe, expect, it, vi } from "vitest";
import {
  PATIENT_BUTTONS as B,
  type Charge,
  deliverCodiNotices,
  handlePatientMessage,
  type PatientFlowDeps,
  type PatientMessage,
  type PaymentTransaction,
} from "./index.js";
import { memoryPayments } from "./testing/memory.js";

// D29: el cobro CoDi vence a los 10 min. Un aviso antes de vencer, uno al
// vencer con «¿Qué prefieres?» y un solo recordatorio 15 min después; luego,
// nada. Reloj falso; datos inventados.

const T0 = Date.parse("2026-12-15T18:00:00Z");
const MIN = 60_000;
const PHONE = "5512345678";
const patient = {
  alias: "Valeria Ruiz",
  phone: PHONE,
  consent: true,
  reminders: true,
};

function setup(
  o: {
    method?: "push" | "qr";
    window?: "open" | "closed";
    lookup?: (id: string) => PaymentTransaction | null;
  } = {},
) {
  let now = T0;
  const charge: Charge = {
    id: "abcdef0123456789",
    operatorId: "op",
    patient,
    amountMinor: 55000,
    concept: "Consulta",
    appointmentAt: "2026-12-18T17:00-06:00",
    createdAt: new Date(T0).toISOString(),
    draftExpiresAt: new Date(T0 + 3_600_000).toISOString(),
    status: "offered",
    attendance: "scheduled",
    flow: {
      step: o.method === "qr" ? "method" : "phone",
      updatedAt: new Date(T0).toISOString(),
    },
  };
  const store = memoryPayments([patient], [charge]);
  const sent: PatientMessage[] = [];
  const alerts: string[] = [];
  let tx = 0;
  const gateway = {
    create: vi.fn(async () => ({
      status: "accepted" as const,
      transactionId: `01TX${String(++tx).padStart(22, "0")}`,
      codiId: "00000000000000000000",
    })),
    createQr: vi.fn(async () => ({
      status: "accepted" as const,
      qrId: `qr${++tx}abcdef`,
      image: "iVBORw0KGgo=",
    })),
    get: vi.fn(
      async (id: string): Promise<PaymentTransaction | null> =>
        o.lookup
          ? o.lookup(id)
          : {
              id,
              amountMinor: 55000,
              status: "PENDING",
              currency: "MXN",
              payableType: "API_CODI_PN",
              paymentMethod: "CODI",
            },
    ),
  };
  const deps = (): PatientFlowDeps => ({
    store,
    gateway,
    send: {
      send: vi.fn(async (_phone: string, m: PatientMessage) => {
        sent.push(m);
      }),
      sendImage: vi.fn(async () => {}),
      sendTemplate: vi.fn(async () => false),
      hasTemplate: () => false,
    },
    now: () => new Date(now),
    simulated: false,
    clinic: async () => "Consultorio Dra. López",
    window: {
      lastInbound: async () =>
        o.window === "closed"
          ? new Date(now - 25 * 3_600_000)
          : new Date(now - MIN),
    },
    alert: vi.fn(async (_c: Charge, kind: string) => {
      alerts.push(kind);
    }),
  });
  let d = deps();
  const tap = (id: string) =>
    handlePatientMessage(d, {
      id: `m-${now}`,
      businessId: "b",
      phone: PHONE,
      input: { kind: "button", id },
      receivedAt: new Date(now).toISOString(),
    });
  return {
    store,
    gateway,
    sent,
    alerts,
    tap,
    at: (ms: number) => {
      now = T0 + ms;
    },
    tick: () => deliverCodiNotices(d),
    /** El worker se reinicia: puertos nuevos, mismo Mongo. */
    restart: () => {
      d = deps();
    },
    charge: () => store.charges[0] as Charge,
  };
}

/** Paga por push (el paciente confirma su celular) en T0. */
async function payByPush(s: ReturnType<typeof setup>) {
  s.at(0);
  await s.tap(B.telSi);
  expect(s.charge().status).toBe("pending");
  expect(s.charge().expiresAt).toBe(new Date(T0 + 10 * MIN).toISOString());
  s.sent.length = 0;
  s.alerts.length = 0;
}

const EXPIRED_PUSH = {
  text: "Tu cobro CoDi venció sin pagarse. ¿Qué prefieres?",
  buttons: [
    { id: "pac_otro_codigo", title: "Mandar otro código" },
    { id: "pac_pagar_despues", title: "Pagar después" },
    { id: "pac_cambiar", title: "Cambiar la cita" },
  ],
};

describe("cobro CoDi que vence (D29)", () => {
  it("línea de tiempo: aviso una vez → vencido una vez → un recordatorio a los 15 min → silencio", async () => {
    const s = setup();
    await payByPush(s);
    s.at(6 * MIN);
    expect(await s.tick()).toBe(0);
    s.at(7 * MIN);
    expect(await s.tick()).toBe(1);
    expect(s.sent.at(-1)).toEqual({
      text: "Tu cobro CoDi vence en unos minutos. ¿Sigues ahí? Ábrelo en tu banco y toca *Pagar*.",
    });
    s.at(8 * MIN);
    expect(await s.tick()).toBe(0);
    // Al vencer hay un minuto de gracia (como `expiring`).
    s.at(10 * MIN + 30_000);
    expect(await s.tick()).toBe(0);
    s.at(11 * MIN);
    expect(await s.tick()).toBe(1);
    expect(s.sent.at(-1)).toEqual(EXPIRED_PUSH);
    s.at(12 * MIN);
    expect(await s.tick()).toBe(0);
    s.at(26 * MIN - 1_000);
    expect(await s.tick()).toBe(0);
    s.at(26 * MIN);
    expect(await s.tick()).toBe(1);
    expect(s.sent.at(-1)).toEqual({
      ...EXPIRED_PUSH,
      text: "¿Seguimos con tu pago? Tu cobro CoDi venció sin pagarse. ¿Qué prefieres?",
    });
    expect(s.alerts).toEqual(["payment_unanswered"]);
    for (const m of [27, 45, 90, 200]) {
      s.at(m * MIN);
      expect(await s.tick()).toBe(0);
    }
    expect(s.sent).toHaveLength(3);
    expect(s.charge().flow?.codi).toEqual({
      warnedAt: new Date(T0 + 7 * MIN).toISOString(),
      expiredAt: new Date(T0 + 11 * MIN).toISOString(),
      nudgedAt: new Date(T0 + 26 * MIN).toISOString(),
    });
  });

  it("un reinicio del worker o dos ciclos cruzados no repiten ningún aviso", async () => {
    const s = setup();
    await payByPush(s);
    s.at(7 * MIN);
    await Promise.all([s.tick(), s.tick()]);
    s.restart();
    expect(await s.tick()).toBe(0);
    s.at(11 * MIN);
    await s.tick();
    s.restart();
    expect(await s.tick()).toBe(0);
    expect(s.sent).toHaveLength(2);
  });

  it("«Mandar otro código» con la anterior sin pagar: otra solicitud en el MISMO cobro y avisos de nuevo", async () => {
    const s = setup();
    await payByPush(s);
    s.at(11 * MIN);
    await s.tick();
    const previous = s.charge().transactionId as string;
    s.at(12 * MIN);
    await s.tap(B.otroCodigo);
    expect(s.gateway.get).toHaveBeenCalledWith(previous);
    expect(s.gateway.create).toHaveBeenCalledTimes(2);
    expect(s.store.charges).toHaveLength(1);
    const c = s.charge();
    expect(c.status).toBe("pending");
    expect(c.transactionId).not.toBe(previous);
    expect(c.expiresAt).toBe(new Date(T0 + 22 * MIN).toISOString());
    expect(c.flow?.codi).toEqual({ retries: 1 });
    expect(s.sent.at(-1)?.text).toContain("Te mandé tu cobro CoDi de *$550");
    // Tocar el botón otra vez (entrega duplicada) no crea una tercera.
    await s.tap(B.otroCodigo);
    expect(s.gateway.create).toHaveBeenCalledTimes(2);
    // La nueva solicitud tiene sus propios avisos.
    s.at(19 * MIN);
    expect(await s.tick()).toBe(1);
    s.at(23 * MIN);
    expect(await s.tick()).toBe(1);
    expect(s.sent.at(-1)?.buttons?.[0]?.id).toBe("pac_otro_codigo");
  });

  it("tope de 2 códigos nuevos: después ya no se ofrece y lo decide ella", async () => {
    const s = setup();
    await payByPush(s);
    for (let round = 0; round < 2; round++) {
      s.at(round * 12 * MIN + 11 * MIN);
      await s.tick();
      s.at(round * 12 * MIN + 12 * MIN);
      await s.tap(B.otroCodigo);
    }
    expect(s.gateway.create).toHaveBeenCalledTimes(3);
    expect(s.charge().flow?.codi?.retries).toBe(2);
    s.at(35 * MIN);
    await s.tick();
    expect(s.sent.at(-1)?.buttons?.map((b) => b.id)).toEqual([
      "pac_pagar_despues",
      "pac_cambiar",
    ]);
    // Un botón viejo de «Mandar otro código» no crea otra.
    s.alerts.length = 0;
    await s.tap(B.otroCodigo);
    expect(s.gateway.create).toHaveBeenCalledTimes(3);
    expect(s.sent.at(-1)?.text).toBe(
      "Ya te mandé varios códigos. Para no cobrarte de más, Consultorio Dra. López te contactará.",
    );
    expect(s.alerts).toEqual(["payment_unanswered"]);
  });

  it("la anterior ya aparece PAID: no se crea otra ni se acredita sin webhook", async () => {
    const s = setup({
      lookup: (id) => ({
        id,
        amountMinor: 55000,
        status: "PAID",
        currency: "MXN",
        payableType: "API_CODI_PN",
        paymentMethod: "CODI",
      }),
    });
    await payByPush(s);
    s.at(11 * MIN);
    await s.tick();
    await s.tap(B.otroCodigo);
    expect(s.gateway.create).toHaveBeenCalledTimes(1);
    expect(s.charge().status).toBe("pending");
    expect(s.sent.at(-1)?.text).toBe(
      "Tu pago ya aparece en el banco. En cuanto se confirme te aviso por aquí.",
    );
    // Sin más avisos automáticos (el webhook firmado lo confirmará).
    s.at(30 * MIN);
    expect(await s.tick()).toBe(0);
  });

  it("pey no responde: no se crea otra, el consultorio lo contacta y ella recibe payment_unknown", async () => {
    const s = setup({ lookup: () => null });
    await payByPush(s);
    s.at(11 * MIN);
    await s.tick();
    await s.tap(B.otroCodigo);
    expect(s.gateway.create).toHaveBeenCalledTimes(1);
    expect(s.sent.at(-1)?.text).toBe(
      "No pude revisar tu código anterior. Para no cobrarte dos veces, Consultorio Dra. López te contactará.",
    );
    expect(s.alerts).toEqual(["payment_unknown"]);
    s.at(30 * MIN);
    expect(await s.tick()).toBe(0);
  });

  it("«Pagar después»: una alerta a ella y ningún aviso más", async () => {
    const s = setup();
    await payByPush(s);
    s.at(11 * MIN);
    await s.tick();
    await s.tap(B.despues);
    expect(s.sent.at(-1)?.text).toBe(
      "Va. Cuando quieras pagar, escríbele a Consultorio Dra. López.",
    );
    expect(s.alerts).toEqual(["payment_unanswered"]);
    await s.tap(B.despues);
    expect(s.alerts).toEqual(["payment_unanswered"]);
    s.at(30 * MIN);
    expect(await s.tick()).toBe(0);
  });

  it("«Cambiar la cita»: el camino de siempre para reagendar y sin recordatorio", async () => {
    const s = setup();
    await payByPush(s);
    s.at(11 * MIN);
    await s.tick();
    await s.tap(B.cambiar);
    expect(s.charge().flow?.step).toBe("reschedule");
    expect(s.sent.at(-1)?.text).toContain("¿Qué día y hora te acomodan?");
    s.at(30 * MIN);
    expect(await s.tick()).toBe(0);
  });

  it("con la ventana cerrada no sale nada (ni se gasta el aviso)", async () => {
    const s = setup({ window: "closed" });
    await payByPush(s);
    for (const m of [7, 11, 26]) {
      s.at(m * MIN);
      expect(await s.tick()).toBe(0);
    }
    expect(s.sent).toHaveLength(0);
    expect(s.charge().flow?.codi).toBeUndefined();
  });

  it("un pago que llega a medio camino detiene todo; con BAJA tampoco sale nada", async () => {
    const s = setup();
    await payByPush(s);
    s.at(7 * MIN);
    await s.tick();
    // El webhook firmado + consulta PAID ya lo acreditaron.
    s.charge().status = "verified";
    for (const m of [11, 26]) {
      s.at(m * MIN);
      expect(await s.tick()).toBe(0);
    }
    expect(s.sent).toHaveLength(1);
    const optedOut = setup();
    await payByPush(optedOut);
    optedOut.store.patientRows[0] = { ...patient, consent: false };
    optedOut.at(11 * MIN);
    expect(await optedOut.tick()).toBe(0);
  });

  it("QR: el aviso de vencimiento no ofrece otro código (pey no deja consultar un QR sin pagar)", async () => {
    const s = setup({ method: "qr" });
    s.at(0);
    await s.tap(B.qr);
    expect(s.charge().status).toBe("pending");
    s.at(7 * MIN);
    await s.tick();
    expect(s.sent.at(-1)?.text).toBe(
      "Tu código QR vence en unos minutos. ¿Sigues ahí? Ábrelo desde tu app del banco → CoDi → leer QR.",
    );
    s.at(11 * MIN);
    await s.tick();
    expect(s.sent.at(-1)).toEqual({
      text: "Tu código QR venció sin pagarse. ¿Qué prefieres?",
      buttons: [
        { id: "pac_pagar_despues", title: "Pagar después" },
        { id: "pac_cambiar", title: "Cambiar la cita" },
      ],
    });
    await s.tap(B.otroCodigo);
    expect(s.gateway.createQr).toHaveBeenCalledTimes(1);
    expect(s.sent.at(-1)?.text).toBe(
      "No puedo revisar tu código QR anterior. Para no cobrarte dos veces, Consultorio Dra. López te contactará.",
    );
  });
});

// D31: pey no contestó claro al crear el cobro (timeout o respuesta rara),
// pero la solicitud pudo llegar al banco. Ni al paciente se le dice que
// falló ni a ella se le alarma; al vencer queda `expired` como cualquier otro.
describe("D31 · cobro sin respuesta clara de pey", () => {
  const unknownOnce = (s: ReturnType<typeof setup>) => {
    s.gateway.create.mockImplementationOnce(
      async () => ({ status: "unknown" }) as never,
    );
  };
  // El paso del ciclo del worker (runPaymentMaintenance → expireUncertain).
  const maintain = (s: ReturnType<typeof setup>, ms: number) =>
    s.store.expireUncertain?.(new Date(T0 + ms));

  it("el paciente lee que revise su banco y ella no recibe alarma", async () => {
    const s = setup();
    unknownOnce(s);
    s.at(0);
    await s.tap(B.telSi);
    expect(s.charge().status).toBe("unknown");
    expect(s.sent.at(-1)?.text).toBe(
      "Te mandé tu cobro CoDi de *$550.00*.\n\n1. Abre la app de tu banco.\n2. Si te aparece, toca *Pagar*.\n\nVence en 10 min. Si no te aparece, al vencer te ofrezco otro.",
    );
    expect(s.alerts).toEqual([]);
  });

  it("sin pago, al vencer con margen queda expired, se le ofrece otro y el nuevo sí se crea", async () => {
    const s = setup();
    unknownOnce(s);
    s.at(0);
    await s.tap(B.telSi);
    // Antes del margen sigue en unknown (un webhook aún podría llegar).
    await maintain(s, 11 * MIN);
    expect(s.charge().status).toBe("unknown");
    await maintain(s, 13 * MIN);
    expect(s.charge().status).toBe("expired");
    s.at(13 * MIN);
    s.sent.length = 0;
    expect(await s.tick()).toBe(1);
    expect(s.sent.at(-1)?.text).toBe(
      "Tu cobro CoDi venció sin pagarse. ¿Qué prefieres?",
    );
    await s.tap(B.otroCodigo);
    // No hay transactionId que consultar: ya no se puede pagar, va otro.
    expect(s.gateway.get).not.toHaveBeenCalled();
    expect(s.gateway.create).toHaveBeenCalledTimes(2);
    expect(s.charge().status).toBe("pending");
    // La única alerta es la del cobro nuevo que sí salió.
    expect(s.alerts).toEqual(["payment_sent"]);
  });
});
