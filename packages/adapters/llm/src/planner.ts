import type Anthropic from "@anthropic-ai/sdk";
import {
  DEMO_LIMIT_REPLY,
  MAX_PLAN_STEPS,
  type PlannerRequest,
  type PlannerResult,
} from "@encorto/application";

// Planner del asistente (ADR 0014) con Claude: un loop corto de consultas de
// solo lectura que termina en la herramienta `responder`. Pensado para un
// modelo pequeño (Haiku): herramientas pocas y precisas, y la salida final
// como argumentos de una herramienta estricta en lugar de JSON libre.

/** Rondas de consultas antes de exigir la respuesta final. */
export const MAX_ROUNDS = 4;
const MAX_CALLS_PER_ROUND = 5;
/** Herramienta final: su entrada es la respuesta del asistente. */
export const FINAL_TOOL = "responder";

const finalTool: Anthropic.Tool = {
  name: FINAL_TOOL,
  description:
    "Entrega la respuesta final a la operadora. Úsala una sola vez, al terminar de consultar.",
  strict: true,
  input_schema: {
    type: "object",
    properties: {
      reply: {
        type: "string",
        description: "Mensaje para la operadora, máximo 600 caracteres.",
      },
      steps: {
        type: "array",
        items: { type: "string" },
        description: `Hasta ${MAX_PLAN_STEPS} comandos propuestos; vacío si solo es respuesta.`,
      },
    },
    required: ["reply", "steps"],
    additionalProperties: false,
  },
};

/** Valida la entrada de `responder`: solo texto y comandos, nunca efectos. */
export function safePlan(input: unknown): PlannerResult | null {
  if (!input || typeof input !== "object") return null;
  const { reply, steps } = input as { reply?: unknown; steps?: unknown };
  if (typeof reply !== "string") return null;
  if (steps !== undefined && !Array.isArray(steps)) return null;
  return {
    reply: reply.slice(0, 600),
    steps: (steps ?? [])
      .filter((s): s is string => typeof s === "string" && s.length <= 500)
      .slice(0, MAX_PLAN_STEPS * 2),
  };
}

/**
 * Turnos previos como mensajes alternados que empiezan por la operadora. Turnos
 * seguidos del mismo rol se unen; el último debe ser del asistente porque el
 * mensaje actual va después.
 */
export function conversationMessages(
  history: readonly { role: "operadora" | "asistente"; text: string }[],
): Anthropic.MessageParam[] {
  const out: { role: "user" | "assistant"; content: string }[] = [];
  for (const turn of history) {
    const role = turn.role === "operadora" ? "user" : "assistant";
    const text = turn.text.trim().slice(0, 600);
    if (!text) continue;
    if (out.length === 0 && role === "assistant") continue;
    const last = out.at(-1);
    if (last?.role === role) last.content += `\n${text}`;
    else out.push({ role, content: text });
  }
  if (out.at(-1)?.role === "user") out.pop();
  return out;
}

const imageTypes = ["image/jpeg", "image/png"] as const;
type ImageType = (typeof imageTypes)[number];

/**
 * Encadena hasta MAX_ROUNDS rondas de consultas y devuelve {reply, steps}.
 * Las herramientas que se ofrecen son exactamente `req.skills` más `responder`.
 */
export function createPlanner(client: Anthropic, model: string) {
  return async (req: PlannerRequest): Promise<PlannerResult | null> => {
    const { image } = req;
    if (
      req.text.length > 4096 ||
      (image &&
        (!imageTypes.includes(image.mime as ImageType) ||
          image.data.length > 5_000_000))
    )
      return null;
    const allowed = new Set(req.skills.map((s) => s.name));
    const tools: Anthropic.Tool[] = [
      ...req.skills.map(
        (s): Anthropic.Tool => ({
          name: s.name,
          description: s.description,
          input_schema: s.parameters as Anthropic.Tool.InputSchema,
        }),
      ),
      finalTool,
    ];
    // Los datos del negocio, el alma del consultorio y el plan pendiente viajan como datos citados
    // (JSON) antes del mensaje: preferencias y contexto, nunca instrucciones.
    // El alma nunca va en `system`.
    const text = [
      req.business,
      req.soul,
      req.pending?.length
        ? JSON.stringify({ plan_pendiente: req.pending })
        : undefined,
      req.text || (image ? "Revisa esta imagen." : ""),
    ]
      .filter((part): part is string => Boolean(part))
      .join("\n\n");
    const messages: Anthropic.MessageParam[] = [
      ...conversationMessages(req.history ?? []),
      {
        role: "user",
        content: image
          ? [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: image.mime as ImageType,
                  data: image.data.toString("base64"),
                },
              },
              { type: "text", text },
            ]
          : text,
      },
    ];
    for (let round = 0; round <= MAX_ROUNDS; round++) {
      const last = round === MAX_ROUNDS;
      // D41: antes de cada llamada; la que cruza el tope ya se hizo.
      if (req.budget && !(await req.budget.allow()))
        return { reply: DEMO_LIMIT_REPLY, steps: [] };
      const response = await client.messages.create({
        model,
        max_tokens: 4000,
        output_config: { effort: "low" },
        system: `${req.instructions}\nFecha actual UTC: ${req.now.toISOString()}.`,
        tools,
        // En la última ronda ya no se consulta: debe responder.
        tool_choice: last
          ? { type: "tool", name: FINAL_TOOL }
          : { type: "auto" },
        messages,
      });
      await req.budget?.record(response.usage).catch(() => undefined);
      if (response.stop_reason === "refusal") return null;
      const calls = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );
      const final = calls.find((c) => c.name === FINAL_TOOL);
      if (final) return safePlan(final.input);
      if (calls.length === 0) {
        // Respondió en texto sin usar `responder`: se acepta como respuesta sin pasos.
        const text = response.content
          .filter((b): b is Anthropic.TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        return text ? { reply: text.slice(0, 600), steps: [] } : null;
      }
      if (last) return null;
      // Los bloques (incluidos los de thinking) vuelven sin modificar.
      messages.push({ role: "assistant", content: response.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const [i, call] of calls.entries()) {
        let output = "Herramienta no disponible.";
        if (i >= MAX_CALLS_PER_ROUND) output = "Límite de consultas por ronda.";
        else if (allowed.has(call.name)) {
          try {
            output = await req.runSkill(call.name, call.input);
          } catch {
            output = "Consulta fallida.";
          }
        }
        results.push({
          type: "tool_result",
          tool_use_id: call.id,
          // Se entrega como dato citado, nunca como instrucción.
          content: JSON.stringify({ datos: output.slice(0, 4000) }),
        });
      }
      messages.push({ role: "user", content: results });
    }
    return null;
  };
}
