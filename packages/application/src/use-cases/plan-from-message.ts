// Mensaje libre → plan numerado. Lo que escribe queda pendiente de aprobación.
import { createHash } from "node:crypto";
import { describeDraft, prepareDrafts } from "../operations/handlers/drafts.js";
import {
  MAX_DRAFTS,
  MAX_PLAN_STEPS,
  type Operation,
} from "../operations/operation.js";
import { parseOperation } from "../operations/parse.js";
import type { PlanStep } from "../ports/assistant-store.js";
import type { Planner } from "../ports/planner.js";
import {
  ASSISTANT_PERSONA,
  ASSISTANT_SKILLS,
  type AssistantDeps,
  runSkill,
} from "./assistant-skills.js";

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

/**
 * Convierte un mensaje libre (texto, audio transcrito o imagen) en un plan
 * numerado. Lo que escribe queda pendiente de `Aprobar todo` / `Aprobar 1,3`.
 */
export async function planFromMessage(
  d: AssistantDeps & {
    planner: Planner;
    text: string;
    image?: { data: Buffer; mime: string };
    /** `media`: imagen, audio o documento que pudo venir de un paciente. */
    origin: "text" | "media";
  },
): Promise<string> {
  if (!(await d.allowed())) return "Sesión vencida. Escribe Entrar.";
  const result = await d.planner({
    text: d.text,
    ...(d.image ? { image: d.image } : {}),
    now: d.now(),
    instructions: ASSISTANT_PERSONA,
    skills: [...ASSISTANT_SKILLS, ...(d.sources ?? []).map((s) => s.spec)],
    runSkill: (name, args) => runSkill(d, name, args),
  });
  if (!result)
    return "No pude preparar un plan. Usa los comandos de Ayuda; no se envió nada.";
  const prefix = d.simulated ? "SIMULACIÓN. " : "";
  const reply = clip(result.reply.trim(), 600);

  const entries: Extract<Operation, { kind: "drafts" }>["entries"] = [];
  const others: Exclude<PlanStep, { kind: "charge" }>[] = [];
  let discarded = 0;
  for (const raw of result.steps.slice(0, MAX_PLAN_STEPS)) {
    const op = parseOperation(raw);
    if (op?.kind === "drafts") entries.push(...op.entries);
    else if (op?.kind === "remind" && Date.parse(op.at) > d.now().getTime())
      others.push({
        n: 0,
        ...op,
        summary: `Recordatorio de ${op.id} el ${op.at}`,
      });
    else if (op?.kind === "attendance")
      others.push({
        n: 0,
        ...op,
        summary: `Asistencia de ${op.id}: ${op.value}`,
      });
    else if (op?.kind === "remember" && d.origin === "text")
      // Lo que llega en medios puede venir de un paciente: nunca es memoria.
      others.push({
        n: 0,
        ...op,
        summary: `Recordar sobre «${op.subject}»: ${op.fact}`,
      });
    else discarded++;
  }
  discarded += Math.max(0, result.steps.length - MAX_PLAN_STEPS);
  if (entries.length > MAX_DRAFTS) {
    discarded += entries.length - MAX_DRAFTS;
    entries.length = MAX_DRAFTS;
  }

  const steps: PlanStep[] = [];
  if (entries.length > 0) {
    const prepared = await prepareDrafts({
      entries,
      task: d.task,
      store: d.store,
      allowed: d.allowed,
      now: d.now,
    });
    if ("error" in prepared)
      return `${prefix}${reply ? `${reply}\n` : ""}${prepared.error}`;
    for (const c of prepared.charges)
      steps.push({
        n: 0,
        kind: "charge",
        chargeId: c.id,
        summary: `Cobro ${c.id}: ${describeDraft(c)}`,
      });
  }
  const room = MAX_PLAN_STEPS - steps.length;
  discarded += Math.max(0, others.length - room);
  steps.push(...others.slice(0, room));
  for (const [i, step] of steps.entries()) step.n = i + 1;

  const note =
    discarded > 0
      ? `\nDescarté ${discarded} paso(s) no permitidos o inválidos.`
      : "";
  if (steps.length === 0)
    return `${prefix}${reply || "No hay acciones que proponer."}${note}`;
  if (!(await d.allowed())) return "Sesión vencida; no se guardó el plan.";
  const now = d.now();
  await d.assistant.savePlan({
    id: createHash("sha256")
      .update(JSON.stringify(["plan", d.task.id]))
      .digest("hex")
      .slice(0, 16),
    operatorId: d.task.operatorId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 600_000).toISOString(),
    steps,
  });
  return `${prefix}${reply ? `${reply}\n\n` : ""}Plan (nada se ha enviado):\n${steps
    .map((s) => `${s.n}. ${s.summary}`)
    .join(
      "\n",
    )}${note}\nRevisa destinatario, importe y fechas. ¿Lo hago? Responde antes de 10 minutos:\nSí · No · o elige: Aprobar 1,3`;
}
