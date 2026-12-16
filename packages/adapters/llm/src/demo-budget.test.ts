import {
  DEMO_LIMIT_REPLY,
  type LlmBudget,
  type LlmUsage,
  type PlannerRequest,
} from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { createProposalInterpreter } from "./index.js";

// D36: el adaptador pregunta al tope antes de cada llamada y suma el `usage`
// (con tokens de caché) de cada respuesta. Datos inventados.

const usage = {
  input_tokens: 3_000,
  output_tokens: 400,
  cache_creation_input_tokens: 1_000,
  cache_read_input_tokens: 2_000,
};

const message = (content: unknown[], stop_reason = "tool_use") =>
  Response.json({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content,
    stop_reason,
    stop_sequence: null,
    usage,
  });

/** Primera ronda consulta una herramienta; la segunda responde. */
function interpreter() {
  let calls = 0;
  const transport: typeof fetch = async () => {
    calls++;
    return calls === 1
      ? message([
          { type: "tool_use", id: "toolu_1", name: "agenda", input: {} },
        ])
      : message([
          {
            type: "tool_use",
            id: "toolu_2",
            name: "responder",
            input: { reply: "Listo.", steps: [] },
          },
        ]);
  };
  const llm = createProposalInterpreter({
    apiKey: "synthetic",
    model: "claude-sonnet-5-5",
    transport,
  });
  return { llm, calls: () => calls };
}

const request = (budget?: LlmBudget): PlannerRequest => ({
  text: "¿Qué tengo mañana?",
  now: new Date("2026-12-15T15:00:00Z"),
  instructions: "PERSONA",
  skills: [{ name: "agenda", description: "Agenda", parameters: {} }],
  runSkill: async () => "sin citas",
  ...(budget ? { budget } : {}),
});

function budget(allowances: boolean[]) {
  const seen: LlmUsage[] = [];
  const allow = vi.fn(async () => allowances.shift() ?? true);
  const value: LlmBudget = {
    allow,
    record: async (u) => {
      seen.push(u);
    },
  };
  return { value, seen, allow };
}

describe("D36 · planner con tope", () => {
  it("suma el usage de cada llamada, incluidos los tokens de caché", async () => {
    const { llm, calls } = interpreter();
    const b = budget([]);
    expect(await llm.plan(request(b.value))).toEqual({
      reply: "Listo.",
      steps: [],
    });
    expect(calls()).toBe(2);
    expect(b.allow).toHaveBeenCalledTimes(2);
    expect(b.seen).toHaveLength(2);
    expect(b.seen[0]).toMatchObject(usage);
  });

  it("en el tope no llama al modelo y devuelve la respuesta fija", async () => {
    const { llm, calls } = interpreter();
    const b = budget([false]);
    expect(await llm.plan(request(b.value))).toEqual({
      reply: DEMO_LIMIT_REPLY,
      steps: [],
    });
    expect(calls()).toBe(0);
  });

  it("si cruza el tope a medio turno, la siguiente ronda ya no llama", async () => {
    const { llm, calls } = interpreter();
    const b = budget([true, false]);
    expect((await llm.plan(request(b.value)))?.reply).toBe(DEMO_LIMIT_REPLY);
    expect(calls()).toBe(1);
    expect(b.seen).toHaveLength(1);
  });

  it("sin tope (apagado) se comporta igual que siempre", async () => {
    const { llm, calls } = interpreter();
    expect((await llm.plan(request()))?.reply).toBe("Listo.");
    expect(calls()).toBe(2);
  });

  it("propose: en el tope no llama; bajo el tope suma el usage", async () => {
    let calls = 0;
    const llm = createProposalInterpreter({
      apiKey: "synthetic",
      model: "claude-sonnet-5-5",
      transport: async () => {
        calls++;
        return message([{ type: "text", text: "{}" }], "end_turn");
      },
    });
    const now = new Date("2026-12-15T15:00:00Z");
    expect(
      await llm.propose("Ana 500", now, undefined, budget([false]).value),
    ).toBeNull();
    expect(calls).toBe(0);
    const b = budget([]);
    await llm.propose("Ana 500", now, undefined, b.value);
    expect(calls).toBe(1);
    expect(b.seen[0]).toMatchObject(usage);
  });
});
