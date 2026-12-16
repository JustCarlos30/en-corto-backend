// Cobrar y agendar por chat sin preguntar de más (fix/cobrar-y-agendar-por-chat):
// precio del alta, una sola agenda (cobros + calendario), el cliente elige
// anticipo o total, «siempre» se recuerda, texto limpio para la app,
// teléfono repetido y vocabulario neutro. El modelo es un planner falso: se
// prueban el prompt construido, los datos de las herramientas y lo
// determinista (pasos, anticipo por omisión, agenda, flujo y textos).
import { describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_PERSONA,
  type AssistantDeps,
  PATIENT_BUTTONS as B,
  businessForPrompt,
  type Charge,
  type ChatTask,
  type ConnectedSkill,
  calendarDay,
  decide,
  defaultDeposit,
  describeCalendarDay,
  isHealthBusiness,
  memoryAssistantStore,
  memoryPayments,
  type Patient,
  type PaymentGateway,
  type Planner,
  type PlannerRequest,
  parseCalendarEvents,
  parseOperation,
  patientSummary,
  planFromMessage,
  promptFor,
  runSkill,
} from "./index.js";

const now = new Date("2026-12-15T15:00:00Z"); // 09:00 en CDMX
const task = { id: "task-1", operatorId: "op" } as ChatTask;
const person = (alias: string, phone: string): Patient => ({
  alias,
  phone,
  consent: true,
  reminders: true,
});
const sofia = person("Sofía Ramos", "5511112222");
const bruno = person("Bruno", "5533334444");
const lucia = person("Lucía", "5555556666");
const gateway = { create: vi.fn() } as unknown as PaymentGateway;

const charge = (p: Patient, at: string): Charge => ({
  id: "abcdef0123456789",
  operatorId: "op",
  patient: p,
  amountMinor: 50000,
  concept: "Consulta",
  appointmentAt: at,
  createdAt: now.toISOString(),
  draftExpiresAt: now.toISOString(),
  status: "pending",
  attendance: "scheduled",
});

/** Herramienta `calendario` falsa con la forma de `shapeEvents`. */
const calendarSource = (
  events: { inicio: string; titulo: string }[],
): ConnectedSkill => ({
  spec: { name: "calendario", description: "", parameters: {} },
  run: vi.fn(async () =>
    JSON.stringify(events.map((e, i) => ({ id: `e${i}`, fin: "", ...e }))),
  ),
});

function setup(
  options: {
    charges?: Charge[];
    sources?: ConnectedSkill[];
    facts?: { priceMinor: number; depositMinor: number; specialty?: string };
  } = {},
) {
  const store = memoryPayments([sofia, bruno, lucia], options.charges ?? []);
  const assistant = memoryAssistantStore();
  const deps: AssistantDeps = {
    task,
    store,
    assistant,
    gateway,
    allowed: async () => true,
    now: () => now,
    simulated: false,
    ...(options.sources ? { sources: options.sources } : {}),
  };
  const business = options.facts
    ? vi.fn(async () => options.facts ?? null)
    : undefined;
  return { store, assistant, deps, business };
}

const fakePlanner =
  (
    steps: string[],
    reply = "Te preparo los cobros.",
    seen?: PlannerRequest[],
  ) =>
  async (req: PlannerRequest) => {
    seen?.push(req);
    return { reply, steps };
  };

describe("A · cobrar sin importe: precio del alta como dato", () => {
  it("el modelo recibe precio y anticipo del alta como JSON citado", async () => {
    const s = setup({ facts: { priceMinor: 50000, depositMinor: 20000 } });
    const seen: PlannerRequest[] = [];
    await planFromMessage({
      ...s.deps,
      ...(s.business ? { business: s.business } : {}),
      planner: fakePlanner([], "ok", seen) as Planner,
      text: "Cobra mis citas de hoy",
      origin: "text",
    });
    expect(s.business).toHaveBeenCalledWith("op");
    expect(JSON.parse(seen[0]?.business ?? "{}")).toEqual({
      datos_del_negocio: {
        tipo: "negocio",
        llamar_a_quien_atiende: "cliente",
        precio_habitual: "500.00",
        anticipo_habitual: "200.00",
      },
    });
  });

  it("sin datos del negocio (cuenta fija) igual dice cómo llamar al cliente", () => {
    expect(JSON.parse(businessForPrompt(null))).toEqual({
      datos_del_negocio: {
        tipo: "negocio",
        llamar_a_quien_atiende: "cliente",
        anticipo_habitual: "sin anticipo",
      },
    });
  });

  it("la persona ordena las fuentes del importe y no pregunta si hay alguna", () => {
    expect(ASSISTANT_PERSONA).toContain(
      "usa en este orden: el importe que diga en su mensaje o en esta conversación → lo que guarda memoria (llama memoria {} una vez) → precio_habitual de datos_del_negocio",
    );
    expect(ASSISTANT_PERSONA).toContain(
      "Solo si ninguna de las tres fuentes lo tiene, pregunta el importe una sola vez para todos",
    );
    expect(ASSISTANT_PERSONA).toContain("«COBRA MIS CITAS DE HOY»");
    expect(ASSISTANT_PERSONA).toContain("sin preguntar");
  });
});

describe("B · una sola agenda: cobros + calendario", () => {
  const events = [
    { inicio: "2026-12-15T14:00:00-06:00", titulo: "Cita Sofía" },
    { inicio: "2026-12-15T15:00:00-06:00", titulo: "Cita Bruno" },
    { inicio: "2026-12-15T16:00:00-06:00", titulo: "Junta con proveedor" },
    { inicio: "2026-12-15", titulo: "Bruno vacaciones" },
    { inicio: "2026-12-15T17:00:00-06:00", titulo: "Lucía" },
  ];

  it("cruza eventos con clientes y deja fuera los que ya tienen cobro", () => {
    const day = calendarDay(
      events,
      [charge(lucia, "2026-12-15T17:00-06:00")],
      [sofia, bruno, lucia],
    );
    expect(
      day.appointments.map((a) => [a.patient.alias, a.at, a.title]),
    ).toEqual([
      ["Sofía Ramos", "2026-12-15T14:00:00-06:00", "Cita Sofía"],
      ["Bruno", "2026-12-15T15:00:00-06:00", "Cita Bruno"],
    ]);
    expect(day.charged).toBe(1);
    // Día completo y eventos sin cliente no son citas.
    expect(day.other.map((o) => o.title)).toEqual([
      "Junta con proveedor",
      "Bruno vacaciones",
    ]);
    expect(describeCalendarDay(day, 1)).toContain(
      "Total de citas del día: 3 (1 con cobro, 2 solo en el calendario).",
    );
  });

  it("un nombre de pila que tienen dos clientes queda ambiguo", () => {
    const day = calendarDay(
      [{ inicio: "2026-12-15T10:00:00-06:00", titulo: "Cita Ana" }],
      [],
      [person("Ana López", "5500000001"), person("Ana Ruiz", "5500000002")],
    );
    expect(day.appointments).toEqual([]);
    expect(day.ambiguous[0]?.options).toHaveLength(2);
  });

  it("parseCalendarEvents solo acepta la lista JSON de la herramienta", () => {
    expect(parseCalendarEvents("Google Calendar no está conectado.")).toBe(
      null,
    );
    expect(
      parseCalendarEvents('[{"inicio":"x","titulo":"y","id":"1"}]'),
    ).toEqual([{ inicio: "x", titulo: "y" }]);
  });

  it("«¿cuántos tengo hoy?»: agenda suma las citas del calendario aunque no haya cobros", async () => {
    const source = calendarSource(events);
    const s = setup({ sources: [source] });
    const out = await runSkill(s.deps, "agenda", { day: "2026-12-15" });
    expect(source.run).toHaveBeenCalledWith({ day: "2026-12-15" });
    expect(out).toContain("Sin citas.");
    expect(out).toContain(
      "Total de citas del día: 3 (0 con cobro, 3 solo en el calendario).",
    );
    expect(out).toContain(
      "• Sofía Ramos · teléfono 5511112222 · mar 15 de dic, 14:00 · inicio 2026-12-15T14:00:00-06:00 · evento «Cita Sofía»",
    );
    expect(out).toContain("Junta con proveedor");
  });

  it("sin calendario conectado, agenda es la de siempre", async () => {
    const s = setup();
    const out = await runSkill(s.deps, "agenda", { day: "2026-12-15" });
    expect(out).not.toContain("Total de citas del día");
  });

  it("si el calendario no responde, agenda sigue con los cobros", async () => {
    const s = setup({
      sources: [
        {
          spec: { name: "calendario", description: "", parameters: {} },
          run: async () => {
            throw new Error("caído");
          },
        },
      ],
    });
    const out = await runSkill(s.deps, "agenda", { day: "2026-12-15" });
    expect(out).toContain("Calendario: no respondió");
  });

  it("«Cobra mis citas de hoy»: un Cobrar por cita del calendario, sin preguntas, con anticipo del negocio", async () => {
    const s = setup({ facts: { priceMinor: 50000, depositMinor: 20000 } });
    const out = await planFromMessage({
      ...s.deps,
      ...(s.business ? { business: s.business } : {}),
      // Lo que propone el modelo con la regla: teléfono, hora del evento,
      // precio del alta y sin anticipo explícito.
      planner: fakePlanner([
        "Cobrar 5511112222 | 500.00 | 2026-12-15T14:00:00-06:00 | Consulta",
        "Cobrar 5533334444 | 500.00 | 2026-12-15T15:00:00-06:00 | Consulta",
      ]),
      text: "Cobra mis citas de hoy",
      origin: "text",
    });
    expect(
      s.store.charges.map((c) => [
        c.patient.alias,
        c.depositMinor,
        c.totalMinor,
      ]),
    ).toEqual([
      ["Sofía Ramos", 20000, 50000],
      ["Bruno", 20000, 50000],
    ]);
    expect(out).toContain("1️⃣ 💸 $500.00 a Sofía Ramos");
    expect(out).toContain("2️⃣ 💸 $500.00 a Bruno");
  });

  it("agendar a un cliente es un Cobrar (+ Evento si hay calendario); la persona lo dice", () => {
    expect(ASSISTANT_PERSONA).toContain(
      "es SIEMPRE un paso Cobrar por persona, con su teléfono, esa hora y el importe de IMPORTE SIN PEDIRLO",
    );
    expect(ASSISTANT_PERSONA).toContain(
      "Si está disponible calendario, agrega también su Evento a la misma hora (1 h)",
    );
    expect(ASSISTANT_PERSONA).toContain("«RECUÉRDALE A QUIEN NO HA PAGADO»");
    expect(ASSISTANT_PERSONA).toContain(
      "nunca digas «no tienes citas» si hay citas del calendario",
    );
  });
});

describe("C · el cliente elige anticipo o total", () => {
  it("anticipo por omisión: solo si es > 0 y < importe", () => {
    expect(defaultDeposit({ depositMinor: 20000 }, 50000)).toBe(20000);
    expect(defaultDeposit({ depositMinor: 0 }, 50000)).toBeUndefined();
    expect(defaultDeposit({ depositMinor: 50000 }, 50000)).toBeUndefined();
    expect(defaultDeposit(null, 50000)).toBeUndefined();
  });

  it("un anticipo explícito gana; sin anticipo del negocio va directo al total", async () => {
    const s = setup({ facts: { priceMinor: 50000, depositMinor: 0 } });
    await planFromMessage({
      ...s.deps,
      ...(s.business ? { business: s.business } : {}),
      planner: fakePlanner([
        "Cobrar Bruno | 500 | 2026-12-15T15:00-06:00 | Consulta | anticipo 150",
        "Cobrar Lucía | 500 | 2026-12-15T16:00-06:00 | Consulta",
      ]),
      text: "cóbrales",
      origin: "text",
    });
    expect(s.store.charges.map((c) => c.depositMinor)).toEqual([
      15000,
      undefined,
    ]);
    const [withDeposit, without] = s.store.charges as [Charge, Charge];
    const offer = (c: Charge) => ({
      ...c,
      flow: { step: "offer" as const, updatedAt: now.toISOString() },
    });
    expect(
      decide(offer(withDeposit), { kind: "button", id: B.pagar }).change,
    ).toEqual({ step: "amount" });
    expect(
      decide(offer(without), { kind: "button", id: B.pagar }).change,
    ).toEqual({ step: "codi", amountMinor: 50000 });
  });

  it("nunca se le pregunta a ella anticipo o total", () => {
    expect(ASSISTANT_PERSONA).toContain(
      "nunca le preguntes a ella si cobras el anticipo o el total",
    );
  });

  it("el primer mensaje confirma la cita y luego aparta con el pago", () => {
    const c = {
      ...charge(sofia, "2026-12-15T14:00-06:00"),
      depositMinor: 20000,
      totalMinor: 50000,
    };
    const m = promptFor("offer", c, "Estudio Luna");
    expect(m.text).toBe(
      "Hola Sofía 👋\n¿Confirmas tu cita en Estudio Luna el *martes 15 de diciembre a las 14:00*?\n\nPara apartarla puedes pagar un anticipo de $200.00 o el total de $500.00 con CoDi, el cobro digital del Banco de México.",
    );
    expect(m.buttons).toEqual([
      { id: B.pagar, title: "Confirmar y apartar" },
      { id: B.cambiar, title: "Necesito cambiar" },
    ]);
    for (const b of m.buttons ?? [])
      expect(b.title.length).toBeLessThanOrEqual(20);
  });
});

describe("D · «siempre» se recuerda en el mismo plan", () => {
  it("Recuerda y Cobrar entran juntos al plan", async () => {
    const s = setup({ facts: { priceMinor: 50000, depositMinor: 0 } });
    const out = await planFromMessage({
      ...s.deps,
      ...(s.business ? { business: s.business } : {}),
      planner: fakePlanner([
        "Recuerda Anticipo | siempre es de 200 pesos",
        "Cobrar Bruno | 500 | 2026-12-15T15:00-06:00 | Consulta | anticipo 200",
      ]),
      text: "El anticipo siempre es de 200",
      origin: "text",
    });
    const plan = s.assistant.plans[0];
    expect(plan?.steps.map((st) => st.kind)).toEqual(["charge", "remember"]);
    expect(out).toContain("🧠 Recordar: Anticipo, siempre es de 200 pesos");
    expect(ASSISTANT_PERSONA).toContain(
      "añade en el mismo plan un paso Recuerda con ese dato",
    );
  });
});

describe("E · texto del chat de la app", () => {
  it("lleva la lista pero no pide Sí/No, ni «Aprobar 1,3», ni lleva asteriscos", async () => {
    const s = setup();
    const out = await planFromMessage({
      ...s.deps,
      planner: fakePlanner(
        [
          "Cobrar Bruno | 500 | 2026-12-15T15:00-06:00 | Consulta",
          "Cobrar Lucía | 500 | 2026-12-15T16:00-06:00 | Consulta",
        ],
        "Te preparo a *Bruno* y a *Lucía*.",
      ),
      text: "cóbrales",
      origin: "text",
    });
    expect(out).toBe(
      "Te preparo a Bruno y a Lucía. Sin anticipo: tu cliente verá solo el total. Si quieres pedir anticipo, dime por ejemplo «el anticipo es de 200».\n\n1️⃣ 💸 $500.00 a Bruno · mar 15 de dic, 15:00 · Consulta\n2️⃣ 💸 $500.00 a Lucía · mar 15 de dic, 16:00 · Consulta",
    );
    // El resumen del paso (tarjeta) no cambia.
    expect(s.assistant.plans[0]?.steps[0]?.summary).toContain("*Bruno*");
  });
});

describe("F · teléfono que ya es de otro cliente", () => {
  it("el resumen lo dice y explica lo que pasa al aprobar", () => {
    expect(
      patientSummary(
        { alias: "Mariana", phone: "5511112222", consent: true },
        sofia,
      ),
    ).toBe(
      "👤 ⚠️ El 55 1111 2222 ya es de *Sofía Ramos*: al aprobar se cambia su nombre a *Mariana* (no se crea otro cliente)",
    );
    expect(
      patientSummary(
        { alias: "sofia ramos", phone: "5511112222", consent: true },
        sofia,
      ),
    ).toBe("👤 Actualizar a *Sofía Ramos* · 55 1111 2222");
    expect(
      patientSummary(
        { alias: "Nadia", phone: "5599998888", consent: false },
        undefined,
      ),
    ).toBe("👤 Alta de *Nadia* · 55 9999 8888 · sin mensajes ni cobros");
  });

  it("la propuesta del asistente avisa del teléfono repetido", async () => {
    const s = setup();
    const out = await planFromMessage({
      ...s.deps,
      planner: fakePlanner(
        ["Paciente Mariana | 5511112222 | si"],
        "Te la doy de alta.",
      ),
      text: "agrega a Mariana 55 1111 2222",
      origin: "text",
    });
    expect(out).toContain(
      "ya es de Sofía Ramos: al aprobar se cambia su nombre a Mariana",
    );
  });
});

describe("G · vocabulario según el negocio", () => {
  it("consultorio o especialidad de salud → paciente; el resto → cliente", () => {
    expect(isHealthBusiness("consultorio")).toBe(true);
    expect(isHealthBusiness("Nutrición")).toBe(true);
    expect(isHealthBusiness("estudio o taller")).toBe(false);
    expect(isHealthBusiness("Clases o asesorías")).toBe(false);
    expect(isHealthBusiness("servicios a domicilio")).toBe(false);
    expect(isHealthBusiness("otro")).toBe(false);
    expect(isHealthBusiness(undefined)).toBe(false);
    expect(
      JSON.parse(businessForPrompt({ specialty: "Nutrición", priceMinor: 1 }))
        .datos_del_negocio.llamar_a_quien_atiende,
    ).toBe("paciente");
  });

  it("la persona no da por hecho un consultorio", () => {
    expect(ASSISTANT_PERSONA).toContain(
      "Si no ha usado ninguna, usa llamar_a_quien_atiende",
    );
    expect(ASSISTANT_PERSONA).not.toContain("de un consultorio en México.");
  });

  it("los textos al cliente usan el nombre del negocio, no «el consultorio»", () => {
    const c = {
      ...charge(bruno, "2026-12-15T15:00-06:00"),
      status: "expired" as const,
    };
    expect(promptFor("waiting", c, "Estudio Luna").text).toContain(
      "Estudio Luna te contactará",
    );
    expect(promptFor("handoff", c, "Estudio Luna").text).toBe(
      "Ya le pasé tu mensaje a Estudio Luna.",
    );
  });
});

describe("H e I · «sí» suelto y «todos los agendados hoy»", () => {
  it("un sí a una pregunta de dos opciones toma la opción por omisión", () => {
    expect(ASSISTANT_PERSONA).toContain("SÍ SUELTO");
    expect(ASSISTANT_PERSONA).toContain("no vuelvas a preguntar");
  });

  it("«todos mis contactos» → lista_pacientes; «a todos los agendados hoy» → agenda", () => {
    expect(ASSISTANT_PERSONA).toMatch(
      /«todos mis contactos», «a todos mis clientes» → lista_pacientes/,
    );
    expect(ASSISTANT_PERSONA).toMatch(/«a todos los agendados hoy»\) → agenda/);
  });

  it("los pasos que piden las reglas siguen siendo válidos", () => {
    expect(
      parseOperation(
        "Cobrar 5511112222 | 500.00 | 2026-12-15T14:00:00-06:00 | Consulta",
      )?.kind,
    ).toBe("drafts");
    expect(parseOperation("Recuerda Consulta | cuesta 500 pesos")?.kind).toBe(
      "remember",
    );
  });
});

describe("reglas reconciliadas con #34 (una sola por tema)", () => {
  it("sin reglas duplicadas ni contradictorias", () => {
    const count = (needle: string) =>
      ASSISTANT_PERSONA.split(needle).length - 1;
    expect(count("AGENDAR:")).toBe(1);
    expect(count("RECORDAR LO HABITUAL:")).toBe(1);
    expect(count("VOCABULARIO:")).toBe(1);
    expect(count("IMPORTE SIN PEDIRLO:")).toBe(1);
    expect(ASSISTANT_PERSONA).not.toContain("«SIEMPRE»:");
    expect(ASSISTANT_PERSONA).not.toContain("AGENDAR A UN CLIENTE");
    // La agenda unida reemplaza «consulta el calendario antes de decir que no hay nada».
    expect(ASSISTANT_PERSONA).not.toContain("antes de decir que no hay nada");
    // El orden del importe reemplaza «primero memoria… solo si la memoria no lo tiene».
    expect(ASSISTANT_PERSONA).not.toContain(
      "pregunta el importe solo si la memoria no lo tiene",
    );
    expect(ASSISTANT_PERSONA).toContain(
      "Un Evento solo, sin Cobrar, únicamente si pide explícitamente ponerlo en su Google Calendar sin cobrar o si no es una cita con alguien de su lista",
    );
  });
});
