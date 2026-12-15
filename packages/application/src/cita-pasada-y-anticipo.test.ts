// D27 (fix/cita-pasada-y-anticipo): una cita que ya pasó no se cobra en
// silencio; el anticipo se ve cuando importa (aviso «Sin anticipo…», anticipo
// fijo o en %, y «el anticipo es de 200» lo aplica al cobro y a la cuenta).
// El modelo es un planner falso: se prueba lo determinista.
import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountProfile,
  ASSISTANT_PERSONA,
  type AssistantDeps,
  appMe,
  PATIENT_BUTTONS as B,
  businessForPrompt,
  type Charge,
  type ChatTask,
  type ConnectedSkill,
  calendarDay,
  DEPOSIT_BOTH_MESSAGE,
  DEPOSIT_PERCENT_MESSAGE,
  decide,
  defaultDeposit,
  depositHabit,
  describeCalendarDay,
  memoryAssistantStore,
  memoryPayments,
  type Patient,
  type PaymentGateway,
  type Planner,
  type PlannerRequest,
  parseOperation,
  parseSignup,
  patchProfile,
  percentDeposit,
  planFromMessage,
  promptFor,
  proposeAppPlan,
  runPlanSteps,
  runSkill,
  saveDepositHabit,
  saveSignupDraft,
} from "./index.js";

// 15:35 en CDMX, como en producción.
const NOW = new Date("2026-12-15T21:35:00Z");
const PAST = "2026-12-15T14:00:00-06:00";
const LATER = "2026-12-15T17:00:00-06:00";
const task = { id: "task-1", operatorId: "op" } as ChatTask;
const person = (alias: string, phone: string): Patient => ({
  alias,
  phone,
  consent: true,
  reminders: true,
});
const valeria = person("Valeria Ortiz", "5511112222");
const tomas = person("Tomás", "5533334444");
const gateway = { create: vi.fn() } as unknown as PaymentGateway;

type Facts = {
  priceMinor: number;
  depositMinor: number;
  depositPercent?: number;
  specialty?: string;
};

function setup(
  options: {
    facts?: Facts | null;
    now?: Date;
    sources?: ConnectedSkill[];
  } = {},
) {
  const store = memoryPayments([valeria, tomas]);
  const assistant = memoryAssistantStore();
  let now = options.now ?? NOW;
  const offer = vi.fn(async () => true);
  const deps: AssistantDeps = {
    task,
    store,
    assistant,
    gateway,
    allowed: async () => true,
    now: () => now,
    simulated: false,
    offer,
    ...(options.sources ? { sources: options.sources } : {}),
  };
  const facts =
    options.facts === undefined
      ? { priceMinor: 50000, depositMinor: 0 }
      : options.facts;
  const business = vi.fn(async () => facts);
  return {
    store,
    assistant,
    deps,
    business,
    offer,
    setNow: (d: Date) => {
      now = d;
    },
  };
}

const planner = (
  steps: string[],
  reply = "Te preparo su cobro.",
  seen?: PlannerRequest[],
) =>
  (async (req: PlannerRequest) => {
    seen?.push(req);
    return { reply, steps };
  }) as Planner;

const ask = (s: ReturnType<typeof setup>, steps: string[], reply?: string) =>
  planFromMessage({
    ...s.deps,
    business: s.business,
    planner: planner(steps, reply),
    text: "Puedes lanzar el recordatorio",
    origin: "text",
  });

const withFlow = (c: Charge): Charge => ({
  ...c,
  status: "offered",
  flow: { step: "offer", updatedAt: NOW.toISOString() },
});

describe("Fix 1 · una cita que ya pasó no se cobra en silencio", () => {
  it("la secuencia de producción: «Cobrar … hoy 14:00» a las 15:35 va a «Me falta» y no se guarda plan", async () => {
    const s = setup();
    const out = await ask(
      s,
      [`Cobrar 5511112222 | 500.00 | ${PAST} | Consulta`],
      "Te preparo su cobro de 500 pesos.",
    );
    expect(s.store.charges).toEqual([]);
    expect(s.assistant.plans).toEqual([]);
    expect(out).toContain(
      "⚠️ Me falta para cobrar:\n• Valeria Ortiz: su cita de hoy a las 14:00 ya pasó. ¿La cobro de todos modos o es para otra hora?",
    );
  });

  it("con «| ya pasó» (ella lo confirmó) sí se prepara y el paso lo recuerda", async () => {
    const s = setup();
    await ask(s, [`Cobrar 5511112222 | 500.00 | ${PAST} | Consulta | ya pasó`]);
    expect(s.store.charges).toHaveLength(1);
    expect(s.assistant.plans[0]?.steps[0]).toMatchObject({
      kind: "charge",
      pastOk: true,
    });
  });

  it("margen de 15 minutos: una cita que empezó hace 10 sigue contando", async () => {
    const s = setup({ now: new Date("2026-12-15T20:10:00Z") }); // 14:10
    await ask(s, [`Cobrar 5511112222 | 500.00 | ${PAST} | Consulta`]);
    expect(s.store.charges).toHaveLength(1);
    const late = setup({ now: new Date("2026-12-15T20:16:00Z") }); // 14:16
    await ask(late, [`Cobrar 5511112222 | 500.00 | ${PAST} | Consulta`]);
    expect(late.store.charges).toHaveLength(0);
  });

  it("una hora nueva y futura se prepara normal; las otras del lote siguen", async () => {
    const s = setup();
    const out = await ask(s, [
      `Cobrar Valeria Ortiz | 500 | ${PAST} | Consulta`,
      `Cobrar Tomás | 500 | ${LATER} | Consulta`,
    ]);
    expect(s.store.charges.map((c) => c.patient.alias)).toEqual(["Tomás"]);
    expect(out).toContain("1️⃣ 💸 $500.00 a Tomás");
    expect(out).toContain(
      "• Valeria Ortiz: su cita de hoy a las 14:00 ya pasó.",
    );
  });

  it("POST /v1/plans: solo una cita pasada → 422 con la pregunta; con «| ya pasó» → chargeNew confirmado", async () => {
    const store = memoryPayments([valeria]);
    const assistant = memoryAssistantStore();
    const base = {
      assistant,
      store,
      businessId: "biz",
      operatorId: "op",
      calendar: false,
      now: () => NOW,
    };
    const refused = await proposeAppPlan({
      ...base,
      steps: [`Cobrar 5511112222 | 500 | ${PAST} | Consulta`],
    });
    expect(refused).toEqual({
      kind: "invalid",
      message:
        "No pude preparar ningún cobro: Valeria Ortiz, su cita de hoy a las 14:00 ya pasó. ¿La cobro de todos modos o es para otra hora?",
    });
    const ok = await proposeAppPlan({
      ...base,
      steps: [`Cobrar 5511112222 | 500 | ${PAST} | Consulta | ya pasó`],
    });
    expect(ok.kind).toBe("created");
    expect(assistant.plans.at(-1)?.steps[0]).toMatchObject({
      kind: "chargeNew",
      entry: { pastOk: true },
    });
  });

  it("al ejecutar: si la cita pasó mientras esperaba el «Sí» y no lo confirmó, falla con el mismo texto y no se manda nada", async () => {
    const s = setup({ now: new Date("2026-12-15T19:55:00Z") }); // 13:55
    await ask(s, [`Cobrar 5511112222 | 500 | ${PAST} | Consulta`]);
    const steps = s.assistant.plans[0]?.steps ?? [];
    expect(steps).toHaveLength(1);
    s.setNow(new Date("2026-12-15T20:20:00Z")); // 14:20
    const [result] = await runPlanSteps(s.deps, steps);
    expect(result).toEqual({
      n: 1,
      state: "failed",
      result:
        "⚠️ La cita de *Valeria Ortiz* de hoy a las 14:00 ya pasó. ¿La cobro de todos modos o es para otra hora? No le mandé nada.",
    });
    expect(s.offer).not.toHaveBeenCalled();
    expect(s.store.charges[0]?.status).toBe("draft");
  });

  it("al ejecutar: con «| ya pasó» sí sale la invitación", async () => {
    const s = setup();
    await ask(s, [`Cobrar 5511112222 | 500 | ${PAST} | Consulta | ya pasó`]);
    const [result] = await runPlanSteps(
      s.deps,
      s.assistant.plans[0]?.steps ?? [],
    );
    expect(result?.state).toBe("done");
    expect(s.offer).toHaveBeenCalledTimes(1);
  });

  it("al ejecutar un chargeNew (formulario) sin confirmar, también falla sin crear el cobro", async () => {
    const s = setup();
    const [result] = await runPlanSteps(s.deps, [
      {
        n: 1,
        kind: "chargeNew",
        entry: {
          query: "5511112222",
          amountMinor: 50000,
          appointmentAt: PAST,
          concept: "Consulta",
        },
        summary: "",
      },
    ]);
    expect(result?.state).toBe("failed");
    expect(result?.result).toContain(
      "La cita de *Valeria Ortiz* de hoy a las 14:00 ya pasó.",
    );
    expect(s.store.charges).toEqual([]);
  });

  it("agenda: las citas del calendario que ya pasaron se listan «ya pasó» y no como citas por cobrar", async () => {
    const events = [
      { inicio: "2026-12-15T14:00:00-06:00", titulo: "Cita Valeria" },
      { inicio: "2026-12-15T17:00:00-06:00", titulo: "Cita Tomás" },
    ];
    const day = calendarDay(events, [], [valeria, tomas], NOW);
    expect(day.appointments.map((a) => a.patient.alias)).toEqual(["Tomás"]);
    expect(day.past.map((a) => a.patient.alias)).toEqual(["Valeria Ortiz"]);
    const text = describeCalendarDay(day, 0);
    expect(text).toContain(
      "Total de citas del día: 2 (0 con cobro, 2 solo en el calendario).",
    );
    expect(text).toContain(
      "• Valeria Ortiz · mar 15 de dic, 14:00 · ya pasó · evento «Cita Valeria»",
    );
    expect(text).toContain("no propongas Cobrar");
    const source: ConnectedSkill = {
      spec: { name: "calendario", description: "", parameters: {} },
      run: async () => JSON.stringify(events),
    };
    const s = setup({ sources: [source] });
    const out = await runSkill(s.deps, "agenda", { day: "2026-12-15" });
    expect(out).toContain("ya pasó");
    expect(out).toContain("• Tomás · teléfono 5533334444");
  });

  it("la persona: «recordatorio» es de un cobro existente y una cita pasada se pregunta", () => {
    expect(ASSISTANT_PERSONA).toContain("RECORDATORIO:");
    expect(ASSISTANT_PERSONA).toContain(
      "nunca crees un Cobrar para una hora que ya pasó",
    );
    expect(ASSISTANT_PERSONA).toContain("CITA QUE YA PASÓ:");
    expect(ASSISTANT_PERSONA).toContain("| ya pasó");
  });

  it("parseOperation: «ya pasó» y las formas del anticipo", () => {
    const one = (line: string) => {
      const op = parseOperation(line);
      return op?.kind === "drafts" ? op.entries[0] : op;
    };
    expect(
      one(`Cobrar Ana | 500 | ${PAST} | Consulta | ya pasó`),
    ).toMatchObject({
      pastOk: true,
    });
    expect(
      one(`Cobrar Ana | 500 | ${PAST} | Consulta | anticipo 200 | ya pasó`),
    ).toMatchObject({
      depositMinor: 20000,
      pastOk: true,
    });
    expect(
      one(`Cobrar Ana | 500 | ${LATER} | Consulta | anticipo 30%`),
    ).toMatchObject({
      depositMinor: 15000,
      depositPercent: 30,
    });
    expect(
      one(`Cobrar Ana | 500 | ${LATER} | Consulta | sin anticipo`),
    ).toMatchObject({
      depositMinor: 0,
    });
    expect(
      one(`Cobrar Ana | 500 | ${LATER} | Consulta | anticipo 0`),
    ).toMatchObject({
      depositMinor: 0,
    });
    expect(
      one(`Cobrar Ana | 500 | ${LATER} | Consulta | anticipo 95%`),
    ).toEqual({
      kind: "help",
    });
    expect(
      one(`Cobrar Ana | 500 | ${LATER} | Consulta | anticipo 500`),
    ).toEqual({
      kind: "help",
    });
  });
});

describe("Fix 2 · el anticipo se ve cuando importa", () => {
  const HINT =
    "Sin anticipo: tu cliente verá solo el total. Si quieres pedir anticipo, dime por ejemplo «el anticipo es de 200».";

  it("sin anticipo conocido: la tarjeta del primer cobro y la respuesta lo dicen una vez", async () => {
    const s = setup();
    const out = await ask(
      s,
      [
        `Cobrar Valeria Ortiz | 500 | ${LATER} | Consulta`,
        `Cobrar Tomás | 500 | 2026-12-15T18:00:00-06:00 | Consulta`,
      ],
      "Te preparo los cobros.",
    );
    const [first, second] = s.assistant.plans[0]?.steps ?? [];
    expect(first?.summary).toBe(
      `💸 *$500.00* a *Valeria Ortiz* · mar 15 de dic, 17:00 · Consulta · ${HINT}`,
    );
    expect(second?.summary).not.toContain("Sin anticipo");
    expect(out.split("Sin anticipo").length - 1).toBe(1);
    expect(out.startsWith(`Te preparo los cobros. ${HINT}\n\n1️⃣`)).toBe(true);
  });

  it("negocio de salud: «tu paciente»", async () => {
    const s = setup({
      facts: { priceMinor: 50000, depositMinor: 0, specialty: "Nutrición" },
    });
    const out = await ask(s, [`Cobrar Tomás | 500 | ${LATER} | Consulta`]);
    expect(out).toContain("Sin anticipo: tu paciente verá solo el total.");
  });

  it("no avisa si hay anticipo fijo o en %, si memoria ya tiene el anticipo, o si el plan lo fija", async () => {
    for (const facts of [
      { priceMinor: 50000, depositMinor: 20000 },
      { priceMinor: 50000, depositMinor: 0, depositPercent: 30 },
    ]) {
      const s = setup({ facts });
      const out = await ask(s, [`Cobrar Tomás | 500 | ${LATER} | Consulta`]);
      expect(out).not.toContain("Sin anticipo");
    }
    const remembered = setup();
    await remembered.assistant.remember(
      { id: "m1", subject: "Anticipo", fact: "sin anticipo" },
      "op",
      NOW,
    );
    expect(
      await ask(remembered, [`Cobrar Tomás | 500 | ${LATER} | Consulta`]),
    ).not.toContain("Sin anticipo");
    const setting = setup();
    expect(
      await ask(setting, [
        "Recuerda Anticipo | 200 pesos",
        `Cobrar Tomás | 500 | ${LATER} | Consulta | anticipo 200`,
      ]),
    ).not.toContain("Sin anticipo");
  });

  it("«el anticipo es de 200»: el plan pendiente llega con su Cobrar exacto y el nuevo plan lleva el anticipo; el cliente elige «Anticipo $200» o «Total $500»", async () => {
    const s = setup();
    await ask(s, [`Cobrar 5511112222 | 500 | ${LATER} | Consulta`]);
    const seen: PlannerRequest[] = [];
    await planFromMessage({
      ...s.deps,
      // Cada mensaje del chat es otra tarea.
      task: { ...task, id: "task-2" },
      business: s.business,
      planner: planner(
        [
          "Recuerda Anticipo | 200 pesos",
          `Cobrar 5511112222 | 500.00 | ${LATER} | Consulta | anticipo 200`,
        ],
        "Va con anticipo de 200.",
        seen,
      ),
      text: "el anticipo es de 200",
      origin: "text",
    });
    expect(seen[0]?.pending?.[0]).toContain(
      `→ Cobrar 5511112222 | 500.00 | ${LATER} | Consulta`,
    );
    const charge = s.store.charges.at(-1) as Charge;
    expect([charge.depositMinor, charge.totalMinor]).toEqual([20000, 50000]);
    expect(s.assistant.plans.at(-1)?.steps[0]?.summary).toContain(
      "anticipo *$200.00*",
    );
    const flow = withFlow(charge);
    expect(decide(flow, { kind: "button", id: B.pagar }).change).toEqual({
      step: "amount",
    });
    expect(promptFor("amount", flow, "Estudio Brisa").buttons).toEqual([
      { id: B.anticipo, title: "Anticipo $200.00" },
      { id: B.total, title: "Total $500.00" },
    ]);
  });

  it("anticipo en %: el cobro guarda el monto calculado, la tarjeta dice «(30 %)» y el cliente ve las dos opciones", async () => {
    const s = setup({
      facts: { priceMinor: 50000, depositMinor: 0, depositPercent: 30 },
    });
    await ask(s, [
      `Cobrar Tomás | 500 | ${LATER} | Consulta`,
      // Importe distinto al habitual: el % es de ESE total.
      `Cobrar Valeria Ortiz | 650 | 2026-12-15T18:00:00-06:00 | Consulta`,
    ]);
    expect(
      s.store.charges.map((c) => [c.amountMinor, c.depositMinor, c.totalMinor]),
    ).toEqual([
      [50000, 15000, 50000],
      [65000, 19500, 65000],
    ]);
    expect(s.assistant.plans[0]?.steps[0]?.summary).toBe(
      "💸 *$500.00* a *Tomás* · anticipo *$150.00* (30 %) · mar 15 de dic, 17:00 · Consulta",
    );
    const [a, b] = s.store.charges.map(withFlow) as [Charge, Charge];
    expect(promptFor("amount", a, "x").buttons?.map((x) => x.title)).toEqual([
      "Anticipo $150.00",
      "Total $500.00",
    ]);
    expect(promptFor("amount", b, "x").buttons?.map((x) => x.title)).toEqual([
      "Anticipo $195.00",
      "Total $650.00",
    ]);
    expect(
      decide(
        { ...b, flow: { step: "amount", updatedAt: "" } },
        { kind: "button", id: B.anticipo },
      ).change,
    ).toEqual({
      step: "codi",
      amountMinor: 19500,
    });
  });

  it("anticipo fijo sin cambios; sin anticipo, solo el total; un anticipo dicho para el cobro gana", async () => {
    const fixed = setup({ facts: { priceMinor: 50000, depositMinor: 20000 } });
    await ask(fixed, [`Cobrar Tomás | 500 | ${LATER} | Consulta`]);
    expect(fixed.store.charges[0]?.depositMinor).toBe(20000);
    const none = setup();
    await ask(none, [`Cobrar Tomás | 500 | ${LATER} | Consulta`]);
    const only = withFlow(none.store.charges[0] as Charge);
    expect(only.depositMinor).toBeUndefined();
    expect(decide(only, { kind: "button", id: B.pagar }).change).toEqual({
      step: "codi",
      amountMinor: 50000,
    });
    const said = setup({
      facts: { priceMinor: 50000, depositMinor: 0, depositPercent: 30 },
    });
    await ask(said, [
      `Cobrar Tomás | 500 | ${LATER} | Consulta | anticipo 100`,
      `Cobrar Valeria Ortiz | 500 | 2026-12-15T18:00:00-06:00 | Consulta | sin anticipo`,
    ]);
    expect(said.store.charges.map((c) => c.depositMinor)).toEqual([
      10000,
      undefined,
    ]);
  });

  it("percentDeposit: redondeo al peso, mínimo $1 y menor que el total", () => {
    expect(percentDeposit(50000, 30)).toBe(15000);
    expect(percentDeposit(50050, 30)).toBe(15000); // 150.15 → 150
    expect(percentDeposit(33300, 30)).toBe(10000); // 99.90 → 100
    expect(percentDeposit(25000, 1)).toBe(300); // 2.50 → 3 (mitad hacia arriba)
    expect(percentDeposit(150, 50)).toBe(100); // 0.75 → mínimo $1
    expect(percentDeposit(150, 10)).toBe(100); // 0.15 → mínimo $1
    expect(percentDeposit(100, 50)).toBeUndefined(); // $1 no es menor que $1
    expect(percentDeposit(100, 90)).toBeUndefined();
    expect(percentDeposit(50000, 90)).toBe(45000);
    expect(percentDeposit(50000, 0)).toBeUndefined();
    expect(percentDeposit(50000, 91)).toBeUndefined();
    expect(percentDeposit(50000, 2.5)).toBeUndefined();
    expect(defaultDeposit({ depositPercent: 30, depositMinor: 0 }, 50000)).toBe(
      15000,
    );
    expect(
      defaultDeposit({ depositPercent: 90, depositMinor: 0 }, 100),
    ).toBeUndefined();
  });

  it("datos del negocio: «30 % del total»", () => {
    expect(
      JSON.parse(
        businessForPrompt({
          priceMinor: 50000,
          depositMinor: 0,
          depositPercent: 30,
        }),
      ).datos_del_negocio.anticipo_habitual,
    ).toBe("30 % del total");
  });
});

describe("perfil: depositPercent (contrato aditivo)", () => {
  const CLABE = "002010077777777771";
  const input = {
    nombre: "Ana Prueba",
    consultorio: "Estudio Brisa",
    precio: 500,
    clabe: CLABE,
    titular: "Ana Prueba",
  };
  const profile: AccountProfile = {
    name: "Ana Prueba",
    clinic: "Estudio Brisa",
    priceMinor: 50000,
    depositMinor: 20000,
    clabe: CLABE,
    holder: "Ana Prueba",
  };

  it("valida el rango y que no vengan los dos > 0", () => {
    expect(parseSignup({ ...input, anticipo: 200, anticipo_pct: 30 })).toBe(
      DEPOSIT_BOTH_MESSAGE,
    );
    expect(parseSignup({ ...input, anticipo_pct: 91 })).toBe(
      DEPOSIT_PERCENT_MESSAGE,
    );
    expect(parseSignup({ ...input, anticipo_pct: 2.5 })).toBe(
      DEPOSIT_PERCENT_MESSAGE,
    );
    expect(parseSignup({ ...input, anticipo_pct: -1 })).toBe(
      DEPOSIT_PERCENT_MESSAGE,
    );
    expect(parseSignup({ ...input, anticipo_pct: 30 })).toMatchObject({
      depositMinor: 0,
      depositPercent: 30,
    });
    expect(DEPOSIT_BOTH_MESSAGE).toBe(
      "Elige un anticipo fijo o un porcentaje, no los dos.",
    );
    expect(DEPOSIT_PERCENT_MESSAGE).toBe(
      "El anticipo en porcentaje debe ser un número entero de 0 a 90.",
    );
  });

  it("alta desde la app: depositPercent entra y sale; texto o ambos > 0 → invalid", async () => {
    const accounts = {
      get: async () =>
        ({
          operatorId: "p1",
          phone: "525500000000",
          status: "prospecto",
          createdAt: "",
        }) as Account,
      saveDraft: vi.fn(async () => undefined),
      saveLead: vi.fn(async () => undefined),
    };
    const body = {
      name: "Ana Prueba",
      clinic: "Estudio Brisa",
      priceMinor: 50000,
      clabe: CLABE,
      holder: "Ana Prueba",
    };
    // biome-ignore lint/suspicious/noExplicitAny: fake parcial
    const store = accounts as any;
    expect(
      await saveSignupDraft(store, "p1", { ...body, depositPercent: 30 }),
    ).toMatchObject({
      status: "saved",
      draft: { depositMinor: 0, depositPercent: 30 },
    });
    expect(
      await saveSignupDraft(store, "p1", {
        ...body,
        depositMinor: 20000,
        depositPercent: 30,
      }),
    ).toEqual({ status: "invalid", message: DEPOSIT_BOTH_MESSAGE });
    expect(
      await saveSignupDraft(store, "p1", { ...body, depositPercent: "30" }),
    ).toEqual({
      status: "invalid",
      message: DEPOSIT_PERCENT_MESSAGE,
    });
    expect(await saveSignupDraft(store, "p1", body)).toMatchObject({
      draft: { depositMinor: 0, depositPercent: 0 },
    });
  });

  it("PATCH: uno > 0 apaga el otro; los dos > 0 es error; GET /me trae depositPercent", () => {
    const percent = patchProfile(profile, { depositPercent: 30 });
    expect(percent).toMatchObject({ depositMinor: 0, depositPercent: 30 });
    const back = patchProfile(percent as AccountProfile, {
      depositMinor: 15000,
    });
    expect(back).toMatchObject({ depositMinor: 15000 });
    expect((back as AccountProfile).depositPercent ?? 0).toBe(0);
    expect(
      patchProfile(profile, { depositMinor: 10000, depositPercent: 30 }),
    ).toBe(DEPOSIT_BOTH_MESSAGE);
    expect(patchProfile(profile, { depositPercent: 95 })).toBe(
      DEPOSIT_PERCENT_MESSAGE,
    );
    expect(patchProfile(profile, { depositPercent: "30" })).toBe(
      DEPOSIT_PERCENT_MESSAGE,
    );
    const me = (p: AccountProfile) =>
      appMe(
        { operatorId: "op", businessId: "biz", phone: "" },
        {
          operatorId: "op",
          phone: "",
          status: "activa",
          profile: p,
          createdAt: "",
        },
      ).profile;
    expect(me(profile)).toMatchObject({
      depositMinor: 20000,
      depositPercent: 0,
    });
    expect(me(percent as AccountProfile)).toMatchObject({
      depositMinor: 0,
      depositPercent: 30,
    });
  });

  it("«pide 30 % de anticipo» / «el anticipo es de 200» / «ya no pidas anticipo» → anticipo de la cuenta", async () => {
    expect(depositHabit("Anticipo", "30 % del total")).toEqual({
      depositMinor: 0,
      depositPercent: 30,
    });
    expect(depositHabit("Anticipo", "siempre es de 200 pesos")).toEqual({
      depositMinor: 20000,
      depositPercent: 0,
    });
    expect(depositHabit("Anticipo", "ya no pidas anticipo")).toEqual({
      depositMinor: 0,
      depositPercent: 0,
    });
    expect(depositHabit("Anticipo", "sin anticipo")).toEqual({
      depositMinor: 0,
      depositPercent: 0,
    });
    expect(depositHabit("Consulta", "cuesta 500 pesos")).toBeNull();
    expect(depositHabit("Anticipo", "95 %")).toBeNull();

    const writes: unknown[] = [];
    const accounts = {
      get: async () =>
        ({
          operatorId: "op",
          phone: "",
          status: "activa",
          profile,
          createdAt: "",
        }) as Account,
      setDeposit: async (_: string, d: unknown) => {
        writes.push(d);
        return true;
      },
    };
    expect(
      await saveDepositHabit(
        accounts,
        "op",
        { depositMinor: 0, depositPercent: 30 },
        NOW,
      ),
    ).toBe(
      "Desde ahora tu cliente elige entre anticipo (30 % del total) o el total.",
    );
    expect(
      await saveDepositHabit(
        accounts,
        "op",
        { depositMinor: 90000, depositPercent: 0 },
        NOW,
      ),
    ).toContain("mayor que tu precio habitual");
    expect(writes).toEqual([{ depositMinor: 0, depositPercent: 30 }]);

    // Al aprobar el `Recuerda`, el worker deja el anticipo en la cuenta.
    const s = setup();
    const setDeposit = vi.fn(
      async () =>
        "Desde ahora tu cliente elige entre anticipo (30 % del total) o el total.",
    );
    const [result] = await runPlanSteps({ ...s.deps, setDeposit }, [
      {
        n: 1,
        kind: "remember",
        subject: "Anticipo",
        fact: "30 % del total",
        summary: "",
      },
    ]);
    expect(setDeposit).toHaveBeenCalledWith(
      { depositMinor: 0, depositPercent: 30 },
      "op",
    );
    expect(result?.result).toBe(
      "🧠 Lo recordaré: *Anticipo*, 30 % del total. Desde ahora tu cliente elige entre anticipo (30 % del total) o el total.",
    );
  });
});
