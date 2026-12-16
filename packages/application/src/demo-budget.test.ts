import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountStore,
  appMe,
  type Charge,
  createDemoBudget,
  DEMO_LIMIT_REASON,
  type DemoBudgetConfig,
  demoStatus,
  llmCostMicros,
  offerToPatient,
  type PatientSender,
  type PatientTemplate,
  type PatientWindow,
  type PaymentStore,
  sendConfirmation,
  sendPaymentReminder,
  type TemplateBudget,
  WINDOW_CLOSED_REASON,
} from "./index.js";

// D36: tope de gasto de la demo por cuenta. Datos inventados, reloj fijo.

const NOW = new Date("2026-12-15T15:00:00.000Z");
const TOMORROW = "2026-12-16T10:30:00-06:00";

const prices = {
  inputPerMTok: 2,
  outputPerMTok: 10,
  cacheWritePerMTok: 2.5,
  cacheReadPerMTok: 0.1,
  templateUsd: 0.02,
};
const config: DemoBudgetConfig = {
  budgetUsd: 4,
  exemptOperators: ["op-vip"],
  prices,
};

/** Cuentas en memoria con el mismo `$inc` sin upsert que Mongo. */
function accounts(seed: Partial<Account>[] = []) {
  const rows = new Map<string, Account>(
    seed.map((a) => [
      a.operatorId ?? "op",
      {
        operatorId: "op",
        phone: "5215500000000",
        status: "activa",
        createdAt: NOW.toISOString(),
        ...a,
      } as Account,
    ]),
  );
  const store: Pick<AccountStore, "get" | "addDemoSpend"> = {
    get: async (id) => rows.get(id) ?? null,
    addDemoSpend: async (id, micros) => {
      const row = rows.get(id);
      if (!row) return null;
      row.demoSpendMicros = (row.demoSpendMicros ?? 0) + micros;
      return { ...row };
    },
  };
  return { store, rows };
}

describe("D36 · costo estimado", () => {
  it("tokens × precio, con escritura y lectura de caché, en micro-dólares", () => {
    // 1M de entrada = $2; 100k de salida = $1; 200k de escritura = $0.50;
    // 1M de lectura de caché = $0.10.
    expect(
      llmCostMicros(
        {
          input_tokens: 1_000_000,
          output_tokens: 100_000,
          cache_creation_input_tokens: 200_000,
          cache_read_input_tokens: 1_000_000,
        },
        prices,
      ),
    ).toBe(3_600_000);
    // Una vuelta típica del planner.
    expect(
      llmCostMicros(
        {
          input_tokens: 3_000,
          output_tokens: 400,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: 0,
        },
        prices,
      ),
    ).toBe(10_000);
    expect(llmCostMicros({}, prices)).toBe(0);
    expect(llmCostMicros({ input_tokens: -5 }, prices)).toBe(0);
  });
});

describe("D36 · medidor y tope", () => {
  it("apagado por omisión: sin DEMO_BUDGET_USD no hay medidor", () => {
    const { store } = accounts();
    expect(createDemoBudget({ config: undefined, accounts: store })).toBe(
      undefined,
    );
    expect(
      createDemoBudget({
        config: { ...config, budgetUsd: 0 },
        accounts: store,
      }),
    ).toBeUndefined();
    expect(demoStatus({ operatorId: "op" }, undefined)).toBeNull();
  });

  it("acumula el modelo (con caché) y las plantillas; topa al llegar y lo dice una vez", async () => {
    const { store, rows } = accounts([{ operatorId: "op" }]);
    const log = vi.fn();
    const budget = createDemoBudget({
      config: { ...config, budgetUsd: 0.05 },
      accounts: store,
      log,
    });
    if (!budget) throw new Error("sin medidor");
    const llm = budget.llm("op");
    expect(await llm.allow()).toBe(true);
    await llm.record({
      input_tokens: 5_000,
      output_tokens: 1_000,
      cache_creation_input_tokens: 2_000,
      cache_read_input_tokens: 10_000,
    });
    // 10_000 + 10_000 + 5_000 + 1_000 micro-dólares.
    expect(rows.get("op")?.demoSpendMicros).toBe(26_000);
    await budget.spent("op");
    expect(rows.get("op")?.demoSpendMicros).toBe(46_000);
    expect(await budget.capped("op")).toBe(false);
    expect(log).not.toHaveBeenCalled();
    await budget.spent("op");
    expect(rows.get("op")?.demoSpendMicros).toBe(66_000);
    expect(await budget.capped("op")).toBe(true);
    expect(await llm.allow()).toBe(false);
    expect(await budget.allowed("op")).toBe(false);
    // Solo el operatorId, una sola vez.
    expect(log.mock.calls).toEqual([["Demo budget reached: operatorId=op"]]);
    await budget.spent("op");
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("la dueña de la CLABE de la plataforma, las exentas y las fijas nunca se topan", async () => {
    const { store } = accounts([
      { operatorId: "owner", platformClabeOwner: true, demoSpendMicros: 9e9 },
      { operatorId: "op-vip", demoSpendMicros: 9e9 },
      { operatorId: "op", demoSpendMicros: 4_000_000 },
    ]);
    const log = vi.fn();
    const budget = createDemoBudget({ config, accounts: store, log });
    expect(await budget?.capped("owner")).toBe(false);
    expect(await budget?.capped("op-vip")).toBe(false);
    // Fija: sin cuenta, no hay dónde medir.
    expect(await budget?.capped("fija")).toBe(false);
    await budget?.spent("fija");
    expect(await budget?.capped("op")).toBe(true);
    await budget?.spent("owner");
    expect(log).not.toHaveBeenCalled();
  });

  it("si la cuenta no se puede leer, deja pasar y lo anota sin datos", async () => {
    const log = vi.fn();
    const budget = createDemoBudget({
      config,
      accounts: {
        get: async () => {
          throw new Error("down");
        },
        addDemoSpend: async () => null,
      },
      log,
    });
    expect(await budget?.capped("op")).toBe(false);
    expect(log.mock.calls[0]?.[0]).not.toContain("op");
  });
});

const charge = (over: Partial<Charge> = {}): Charge => ({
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
  appointmentAt: TOMORROW,
  createdAt: NOW.toISOString(),
  draftExpiresAt: NOW.toISOString(),
  status: "offered",
  attendance: "scheduled",
  flow: { step: "offer", updatedAt: NOW.toISOString() },
  ...over,
});

function sender(configured: PatientTemplate[]) {
  const send: PatientSender = {
    send: vi.fn(async () => {}),
    sendImage: vi.fn(async () => {}),
    hasTemplate: vi.fn((name: PatientTemplate) => configured.includes(name)),
    sendTemplate: vi.fn(async () => true),
  };
  return send;
}

const closed: PatientWindow = { lastInbound: async () => null };
const open: PatientWindow = {
  lastInbound: async () => new Date(NOW.getTime() - 60_000),
};
const gate = (allowed: boolean) => {
  const spent = vi.fn(async () => {});
  const templates: TemplateBudget = {
    allowed: vi.fn(async () => allowed),
    spent,
  };
  return { templates, spent };
};

describe("D36 · plantillas al paciente", () => {
  it("bajo el tope: la plantilla sale y suma su costo", async () => {
    const send = sender(["apartar"]);
    const { templates, spent } = gate(true);
    const result = await offerToPatient(
      {
        send,
        clinic: async () => "Estudio Luna",
        simulated: false,
        now: () => NOW,
        window: closed,
        templates,
      },
      charge(),
    );
    expect(result).toBe(true);
    expect(send.sendTemplate).toHaveBeenCalledTimes(1);
    expect(spent).toHaveBeenCalledWith("op");
  });

  it("en el tope y sin ventana: la invitación no sale y dice por qué", async () => {
    const send = sender(["apartar"]);
    const { templates, spent } = gate(false);
    const result = await offerToPatient(
      {
        send,
        clinic: async () => "Estudio Luna",
        simulated: false,
        now: () => NOW,
        window: closed,
        templates,
      },
      charge(),
    );
    expect(result).toEqual({ reason: DEMO_LIMIT_REASON });
    expect(send.sendTemplate).not.toHaveBeenCalled();
    expect(send.send).not.toHaveBeenCalled();
    expect(spent).not.toHaveBeenCalled();
  });

  it("en el tope con la ventana abierta: sale como texto libre (gratis)", async () => {
    const send = sender(["apartar"]);
    const { templates, spent } = gate(false);
    const result = await offerToPatient(
      {
        send,
        clinic: async () => "Estudio Luna",
        simulated: false,
        now: () => NOW,
        window: open,
        templates,
      },
      charge(),
    );
    expect(result).toBe(true);
    expect(send.sendTemplate).not.toHaveBeenCalled();
    expect(send.send).toHaveBeenCalledTimes(1);
    expect(spent).not.toHaveBeenCalled();
  });

  it("sin tope configurado nada cambia (mismo motivo de siempre)", async () => {
    const send = sender([]);
    const result = await offerToPatient(
      {
        send,
        clinic: async () => "Estudio Luna",
        simulated: false,
        now: () => NOW,
        window: closed,
      },
      charge(),
    );
    expect(result).toEqual({ reason: WINDOW_CLOSED_REASON });
  });

  it("recordatorio del día anterior y de pago: en el tope no sale la plantilla", async () => {
    const send = sender(["recordatorio"]);
    const { templates, spent } = gate(false);
    const store = {
      patients: async () => [{ consent: true }],
      claimConfirmation: async () => true,
    } as unknown as PaymentStore;
    const alert = vi.fn(async () => {});
    expect(
      await sendConfirmation(
        {
          send,
          clinic: async () => "Estudio Luna",
          simulated: false,
          store,
          now: () => NOW,
          window: closed,
          alert,
          templates,
        },
        charge(),
      ),
    ).toBe(false);
    expect(send.sendTemplate).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith(
      expect.anything(),
      "patient_unreachable",
      undefined,
    );
    const template = vi.fn(async () => true);
    expect(
      await sendPaymentReminder(
        { now: () => NOW, window: closed, alert, templates, template },
        charge(),
      ),
    ).toBe(false);
    expect(template).not.toHaveBeenCalled();
    expect(spent).not.toHaveBeenCalled();
  });

  it("recordatorio de pago bajo el tope: sale y suma", async () => {
    const { templates, spent } = gate(true);
    const template = vi.fn(async () => true);
    expect(
      await sendPaymentReminder(
        { now: () => NOW, window: closed, templates, template },
        charge(),
      ),
    ).toBe(true);
    expect(spent).toHaveBeenCalledWith("op");
  });
});

describe("D36 · Me.demo", () => {
  const caller = { operatorId: "op", businessId: "b1", phone: "" };
  const account = {
    operatorId: "op",
    phone: "",
    status: "activa",
    createdAt: NOW.toISOString(),
    demoSpendMicros: 1_234_567,
  } as Account;

  it("solo con tope y cuenta propia no exenta", () => {
    expect(appMe(caller, account)).not.toHaveProperty("demo");
    expect(appMe(caller, null, "window", { demo: config })).not.toHaveProperty(
      "demo",
    );
    expect(
      appMe(caller, { ...account, platformClabeOwner: true }, "window", {
        demo: config,
      }),
    ).not.toHaveProperty("demo");
    expect(appMe(caller, account, "window", { demo: config }).demo).toEqual({
      capped: false,
      spentUsd: 1.23,
      budgetUsd: 4,
    });
    expect(
      appMe(caller, { ...account, demoSpendMicros: 4_000_000 }, "window", {
        demo: config,
      }).demo?.capped,
    ).toBe(true);
  });
});
