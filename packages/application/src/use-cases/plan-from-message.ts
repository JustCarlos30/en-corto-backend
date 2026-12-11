// Mensaje libre → plan numerado. Lo que escribe queda pendiente de aprobación.
import { createHash } from "node:crypto";
import { type Attendance, formatPesos } from "@yacayo/domain";
import {
  formatPhone,
  formatWhen,
  prepareDrafts,
} from "../operations/handlers/drafts.js";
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
import { planQuestion, stepNumber } from "./conversation.js";

const ATTENDANCE: Record<Attendance, string> = {
  scheduled: "queda con cita",
  attended: "sí llegó ✅",
  missed: "faltó ❌",
  cancelled: "canceló",
};

/** Nombre del paciente de un cobro, para no mostrar IDs internos. */
async function whoPays(d: AssistantDeps, id: string): Promise<string> {
  const charge = await d.store.get(id).catch(() => null);
  return charge ? `*${charge.patient.alias}*` : "el paciente";
}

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
  const pending = await d.assistant.pendingPlan(d.task.operatorId, d.now());
  // Sin sesión identificable no hay historial: cada mensaje empieza de cero.
  const history = d.task.grantId
    ? await d.assistant
        .conversation(d.task.operatorId, d.task.grantId, d.now())
        .catch(() => [])
    : [];
  const result = await d.planner({
    text: d.text,
    ...(history.length > 0 ? { history } : {}),
    ...(pending.length > 0
      ? { pending: pending.map((s) => `${s.n}. ${s.summary}`) }
      : {}),
    ...(d.image ? { image: d.image } : {}),
    now: d.now(),
    instructions: ASSISTANT_PERSONA,
    skills: [...ASSISTANT_SKILLS, ...(d.sources ?? []).map((s) => s.spec)],
    runSkill: (name, args) => runSkill(d, name, args),
  });
  if (!result)
    return "No pude preparar un plan. Usa los comandos de Ayuda; no se envió nada.";
  const prefix = d.simulated ? "SIMULACIÓN. " : "";
  const reply = clip(result.reply.trim(), 320);

  const entries: Extract<Operation, { kind: "drafts" }>["entries"] = [];
  const others: Exclude<PlanStep, { kind: "charge" }>[] = [];
  let discarded = 0;
  // Conectar solo manda a la operadora su propio enlace de un uso; la
  // autorización real la da ella en el proveedor, así que no pasa por el plan.
  let link = "";
  for (const raw of result.steps.slice(0, MAX_PLAN_STEPS)) {
    const op = parseOperation(raw);
    if (op?.kind === "connect" && d.connect) {
      if (!link) link = await d.connect(op.provider);
    } else if (op?.kind === "drafts") entries.push(...op.entries);
    else if (op?.kind === "remind" && Date.parse(op.at) > d.now().getTime())
      others.push({
        n: 0,
        ...op,
        summary: `⏰ Recordarle a ${await whoPays(d, op.id)} su pago · ${formatWhen(op.at)}`,
      });
    else if (op?.kind === "attendance")
      others.push({
        n: 0,
        ...op,
        summary: `📋 ${await whoPays(d, op.id)} ${ATTENDANCE[op.value]}`,
      });
    else if (op?.kind === "patient") {
      // El consentimiento lo declara la operadora al aprobar el plan, que lo
      // muestra explícito. Lo que diga una foto o un audio no basta por sí solo.
      const consent = op.consent;
      if (others.some((o) => o.kind === "patient" && o.phone === op.phone))
        discarded++;
      else
        others.push({
          n: 0,
          kind: "patient",
          alias: op.alias,
          phone: op.phone,
          consent,
          summary: `👤 Alta de *${op.alias}* · ${formatPhone(op.phone)}${consent ? "" : " · sin mensajes ni cobros"}`,
        });
    } else if (op?.kind === "event" && d.calendar)
      // Solo con un calendario conectado que acepte citas (ADR 0018).
      others.push({
        n: 0,
        ...op,
        summary: `📅 Agendar *${op.title}* · ${formatWhen(op.start)}`,
      });
    else if (op?.kind === "remember" && d.origin === "text")
      // Lo que llega en medios puede venir de un paciente: nunca es memoria.
      others.push({
        n: 0,
        ...op,
        summary: `🧠 Recordar: *${op.subject}*, ${op.fact}`,
      });
    else discarded++;
  }
  discarded += Math.max(0, result.steps.length - MAX_PLAN_STEPS);
  if (entries.length > MAX_DRAFTS) {
    discarded += entries.length - MAX_DRAFTS;
    entries.length = MAX_DRAFTS;
  }

  const steps: PlanStep[] = [];
  let chargeProblem = "";
  if (entries.length > 0) {
    const prepared = await prepareDrafts({
      entries,
      task: d.task,
      store: d.store,
      allowed: d.allowed,
      now: d.now,
    });
    // Sin cobros, pero el resto del plan (p. ej. dar consentimiento) sigue.
    if ("error" in prepared) chargeProblem = prepared.error;
    else
      for (const c of prepared.charges)
        steps.push({
          n: 0,
          kind: "charge",
          chargeId: c.id,
          summary: `💸 *$${formatPesos(c.amountMinor)}* a *${c.patient.alias}* · ${formatWhen(c.appointmentAt)} · ${c.concept}`,
        });
  }
  const room = MAX_PLAN_STEPS - steps.length;
  discarded += Math.max(0, others.length - room);
  steps.push(...others.slice(0, room));
  for (const [i, step] of steps.entries()) step.n = i + 1;

  const note = `${
    discarded > 0
      ? `\n⚠️ Descarté ${discarded} paso(s) no permitidos o inválidos.`
      : ""
  }${chargeProblem ? `\n⚠️ Cobro no preparado: ${chargeProblem}${others.some((o) => o.kind === "patient") ? " Aprueba primero el paciente y luego pídeme el cobro." : ""}` : ""}`;
  const linkText = link ? `\n\n${link}` : "";
  if (steps.length === 0)
    return link
      ? `${prefix}${reply ? `${reply}\n\n` : ""}${link}${note}`
      : `${prefix}${reply || "No hay acciones que proponer."}${note}`;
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
  const attests = steps.some((s) => s.kind === "patient" && s.consent)
    ? "\nℹ️ Al confirmar, declaras que acepta mensajes y cobros."
    : "";
  return `${prefix}${reply ? `${reply}\n\n` : ""}${steps
    .map((s) => `${stepNumber(s.n)} ${s.summary}`)
    .join("\n")}${note}${attests}\n\n${planQuestion(steps.length)}${linkText}`;
}
