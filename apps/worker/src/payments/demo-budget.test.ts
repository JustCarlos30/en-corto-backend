import {
  type Charge,
  type ChatTask,
  DEMO_LIMIT_REPLY,
  type DemoBudget,
  memoryAssistantStore,
  memoryPayments,
  type PlannerRequest,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createYaCayoTemplate } from "../compose/notifications.js";
import { createInterpreter } from "./interpret.js";
import type { PaymentPorts } from "./ports.js";

// D36: con la cuenta en el tope de la demo el equipo no llama al modelo y
// contesta un texto fijo en el mismo chat; «¡Ya cayó!» por plantilla no sale
// (el push ya salió). Datos inventados.

const NOW = new Date("2026-12-15T15:00:00.000Z");
const task = { id: "task-1", operatorId: "op-1" } as ChatTask;
const allowed = async () => true;
const proposal = { kind: "proposal" as const, text: "Cóbrale a Ana 500" };

function demo(capped: boolean) {
  const record = vi.fn(async () => {});
  const value: DemoBudget = {
    capped: vi.fn(async () => capped),
    allowed: vi.fn(async () => !capped),
    spent: vi.fn(async () => {}),
    llm: vi.fn(() => ({ allow: async () => !capped, record })),
  };
  return { value, record };
}

function ports(extra: Partial<PaymentPorts>, assistant = true) {
  const seen: PlannerRequest[] = [];
  const plan = vi.fn(async (req: PlannerRequest) => {
    seen.push(req);
    return { reply: "Listo.", steps: [] };
  });
  const propose = vi.fn(async () => null);
  const value = {
    simulated: false,
    llm: { plan, propose },
    store: memoryPayments([]),
    gateway: { create: vi.fn(), get: vi.fn() },
    ...(assistant ? { assistant: memoryAssistantStore() } : {}),
    now: () => NOW,
    ...extra,
  } as unknown as PaymentPorts;
  return { value, plan, propose, seen };
}

describe("D36 · el equipo en el tope de la demo", () => {
  it("con el asistente: respuesta fija y ninguna llamada al modelo", async () => {
    const d = demo(true);
    const p = ports({ demoBudget: d.value });
    const reply = await createInterpreter(p.value)(proposal, task, allowed);
    expect(reply).toBe(DEMO_LIMIT_REPLY);
    expect(reply).toBe(
      "Llegaste al límite de la demo. Escríbenos para seguir.",
    );
    expect(p.plan).not.toHaveBeenCalled();
    expect(d.value.llm).toHaveBeenCalledWith("op-1");
  });

  it("sin asistente (un solo borrador): tampoco llama al modelo", async () => {
    const d = demo(true);
    const p = ports({ demoBudget: d.value }, false);
    const reply = await createInterpreter(p.value)(proposal, task, allowed);
    expect(reply).toBe(DEMO_LIMIT_REPLY);
    expect(p.propose).not.toHaveBeenCalled();
  });

  it("bajo el tope: el medidor de la operadora viaja en cada PlannerRequest", async () => {
    const d = demo(false);
    const p = ports({ demoBudget: d.value });
    await createInterpreter(p.value)(proposal, task, allowed);
    expect(p.plan).toHaveBeenCalledTimes(1);
    expect(p.seen[0]?.budget).toBeDefined();
  });

  it("apagado (sin DEMO_BUDGET_USD): sin medidor, igual que siempre", async () => {
    const p = ports({});
    await createInterpreter(p.value)(proposal, task, allowed);
    expect(p.plan).toHaveBeenCalledTimes(1);
    expect(p.seen[0]).not.toHaveProperty("budget");
    const solo = ports({}, false);
    await createInterpreter(solo.value)(proposal, task, allowed);
    expect(solo.propose).toHaveBeenCalledWith(proposal.text, NOW);
  });
});

describe("D36 · «¡Ya cayó!» por plantilla", () => {
  afterEach(() => vi.unstubAllGlobals());
  const config = {
    pollMs: 2000,
    yaCayoTemplate: { name: "pago_confirmado", language: "es_MX" },
  };
  const charge = {
    patient: { alias: "Ana" },
    amountMinor: 55000,
  } as Charge;
  const tally = { confirmed: 1, total: 2 };

  it("en el tope no sale la plantilla (el push ya salió) y no suma", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const d = demo(true);
    const template = createYaCayoTemplate({
      config,
      mode: "live",
      apiKey: "k",
      phoneNumberId: "123",
      phoneOf: async () => "5215511112222",
      budget: d.value,
    });
    expect(await template?.("op-1", charge, tally)).toBe("failed");
    expect(fetch).not.toHaveBeenCalled();
    expect(d.value.spent).not.toHaveBeenCalled();
  });

  it("bajo el tope sale y suma su costo", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ messages: [{ id: "wamid.test" }] }, { status: 200 }),
      ),
    );
    const d = demo(false);
    const template = createYaCayoTemplate({
      config,
      mode: "live",
      apiKey: "k",
      phoneNumberId: "123",
      phoneOf: async () => "5215511112222",
      budget: d.value,
    });
    expect(await template?.("op-1", charge, tally)).toBe("accepted");
    expect(d.value.spent).toHaveBeenCalledWith("op-1");
  });
});
