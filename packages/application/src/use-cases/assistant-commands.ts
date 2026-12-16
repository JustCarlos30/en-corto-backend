// Comandos del asistente que escribe la operadora: Aprobar todo/1,3, Recuerda, Memoria, Olvida.
import { createHash } from "node:crypto";
import { executeOperation } from "../operations/execute.js";
import { prepareDrafts } from "../operations/handlers/drafts.js";
import { memoryProblem } from "../operations/memory.js";
import {
  type AssistantOperation,
  MAX_MESSAGE_STEPS,
  type Operation,
} from "../operations/operation.js";
import type { PlanStep, PlanStepResult } from "../ports/assistant-store.js";
import type { AssistantDeps } from "./assistant-skills.js";
import { depositHabit } from "./business-facts.js";
import { stepNumber } from "./conversation.js";
import { appointmentPast, pastAppointmentText } from "./past-appointment.js";
import { cancelReplacedCharges } from "./replaced-plan.js";
import { unconfirmedHabit } from "./unconfirmed-alerts.js";

/** Comandos del asistente que la operadora escribe directamente. */
export async function executeAssistantOperation(
  d: AssistantDeps & {
    operation: AssistantOperation;
    /** Sin plan vigente, un «Sí» o «No» suelto contesta una pregunta del asistente. */
    converse?: (text: string) => Promise<string>;
    /** Tras aprobar o rechazar: avisar `plan.updated` a la app (best effort). */
    planChanged?: () => Promise<void>;
  },
): Promise<string> {
  const op = d.operation;
  if (!(await d.allowed())) return "Sesión vencida. Escribe Entrar.";
  switch (op.kind) {
    case "remember": {
      const problem = memoryProblem(op.subject, op.fact);
      if (problem) return problem;
      return saveMemory(d, op.subject, op.fact);
    }
    case "forget":
      return (await d.assistant.forget(op.id, d.task.operatorId, d.now()))
        ? `Olvidé ${op.id}. Conservamos solo quién y cuándo lo borró.`
        : `${op.id}: no encontrado o ya olvidado.`;
    case "memory": {
      const facts = await d.assistant.recall(op.subject);
      return facts.length === 0
        ? "Sin memorias guardadas."
        : `Memoria aprobada (datos, no pagos):\n${facts
            .map((f) => `${f.id} «${f.subject}»: ${f.fact}`)
            .join("\n")}\nPara borrar: Olvida ID`;
    }
    case "discardPlan": {
      // Descartar sin ejecutar: el plan queda sin pasos pendientes, de forma atómica.
      const discarded = await d.assistant.rejectPlan(
        d.task.operatorId,
        d.now(),
      );
      if (discarded === 0 && op.text && d.converse) return d.converse(op.text);
      if (discarded > 0) await d.planChanged?.().catch(() => undefined);
      return discarded === 0
        ? "No hay un plan pendiente."
        : "👌 Listo, no envié nada.";
    }
    case "approvePlan": {
      const steps = await d.assistant.claimPlanSteps(
        d.task.operatorId,
        op.items,
        d.now(),
      );
      if (steps.length === 0 && op.text && d.converse)
        return d.converse(op.text);
      if (steps.length === 0)
        return "No hay un plan vigente con esos pasos pendientes. Pide uno nuevo.";
      const planId = await approvedPlanId(d, steps);
      const results = await runPlanSteps(
        d,
        steps,
        planId ? { planId } : undefined,
      );
      // El historial del plan (GET /v1/plans) no debe tumbar la respuesta.
      await d.assistant
        .recordPlanResults(d.task.operatorId, results)
        .catch(() => undefined);
      await d.planChanged?.().catch(() => undefined);
      const lines = results.map((r) =>
        steps.length === 1 ? r.result : `${stepNumber(r.n)} ${r.result}`,
      );
      if (results.length < steps.length)
        lines.push("⚠️ Sesión vencida; los pasos restantes no se ejecutaron.");
      return lines.join("\n");
    }
  }
}

/** Un resultado que empieza con aviso es un paso que no se hizo. */
const failed = (text: string) =>
  /^(SIMULACIÓN\. )?⚠️/.test(text) ||
  text.startsWith("📅 El calendario ya no está conectado");

/**
 * Plan al que pertenecen los pasos recién reclamados con un «Sí» (el más
 * reciente de la operadora con esos pasos aprobados), o undefined.
 */
async function approvedPlanId(
  d: Pick<AssistantDeps, "assistant" | "task" | "now">,
  steps: readonly PlanStep[],
): Promise<string | undefined> {
  const ns = steps.map((s) => s.n);
  const recent = await Promise.resolve()
    .then(() =>
      d.assistant.listPlans(d.task.operatorId, { limit: 10 }, d.now()),
    )
    .catch(() => []);
  return recent.find(
    (p) => p.source !== "patient" && ns.every((n) => p.approved.includes(n)),
  )?.id;
}

/**
 * Ejecuta pasos ya reclamados de un plan aprobado, en orden. Es lo que hace el
 * «Sí» de WhatsApp y lo mismo que corre el worker para una aprobación desde la
 * app. Si la sesión vence, para y no devuelve los pasos que faltaban.
 *
 * Con `plan`, un cobro que queda vivo cancela el que dejó vivo para el mismo
 * paciente el plan que este corrigió (D32) y lo dice en el mismo resultado.
 */
export async function runPlanSteps(
  d: Omit<AssistantDeps, "sources" | "connect">,
  steps: readonly PlanStep[],
  plan?: { planId: string },
): Promise<PlanStepResult[]> {
  const run = (operation: Operation) =>
    executeOperation({
      operation,
      task: d.task,
      store: d.store,
      gateway: d.gateway,
      allowed: d.allowed,
      now: d.now,
      simulated: d.simulated,
      ...(d.offer ? { offer: d.offer } : {}),
      ...(d.reminderDelivery ? { reminderDelivery: d.reminderDelivery } : {}),
      ...(d.canCharge ? { canCharge: d.canCharge } : {}),
    });
  const results: PlanStepResult[] = [];
  const messages = steps.filter((s) => s.kind === "message").length;
  for (const step of steps) {
    if (!(await d.allowed())) break;
    let result: string;
    /** Cobro que creó o aprobó este paso (D32). */
    let chargeId: string | undefined;
    if (step.kind === "charge") {
      // Una cita que ya pasó y que ella no confirmó no se cobra (D27): nada
      // le llega al cliente. El borrador vence solo.
      const draft = await d.store.get(step.chargeId).catch(() => null);
      if (
        draft &&
        !step.pastOk &&
        appointmentPast(draft.appointmentAt, d.now())
      )
        result = pastAppointmentText(
          draft.patient.alias,
          draft.appointmentAt,
          d.now(),
        );
      else {
        result = await run({ kind: "approve", ids: [step.chargeId] });
        chargeId = step.chargeId;
      }
    } else if (
      step.kind === "chargeNew" &&
      !step.entry.pastOk &&
      appointmentPast(step.entry.appointmentAt, d.now())
    ) {
      const who = (await d.store.patients(step.entry.query).catch(() => []))[0];
      result = pastAppointmentText(
        who?.alias ?? step.entry.query,
        step.entry.appointmentAt,
        d.now(),
      );
    } else if (step.kind === "chargeNew") {
      // El alta va antes en el mismo plan; si no se guardó, esto lo dice.
      // Un id por paso: dos altas con cobro en el mismo plan no comparten borrador.
      // Un id por paso: `chargeNewDraftId(task.id, n)`.
      const prepared = await prepareDrafts({
        entries: [step.entry],
        task: { ...d.task, id: `${d.task.id}:${step.n}` },
        store: d.store,
        allowed: d.allowed,
        now: d.now,
      });
      result =
        "error" in prepared
          ? `⚠️ No cobré a *${step.entry.query}*: ${prepared.error}`
          : await run({
              kind: "approve",
              ids: prepared.charges.map((c) => c.id),
            });
      if (!("error" in prepared)) chargeId = prepared.charges[0]?.id;
    } else if (step.kind === "cancel")
      result = await run({ kind: "cancel", ids: [step.chargeId] });
    else if (step.kind === "remind")
      result = await run({ kind: "remind", id: step.id, at: step.at });
    else if (step.kind === "attendance")
      result = await run({
        kind: "attendance",
        id: step.id,
        value: step.value,
      });
    else if (step.kind === "patient")
      result = await run({
        kind: "patient",
        alias: step.alias,
        phone: step.phone,
        consent: step.consent,
      });
    else if (step.kind === "move") {
      // La operadora por su cuenta (D17) o el cambio que pidió el paciente.
      result =
        step.by === "operator" && d.moveByOperator
          ? await d.moveByOperator(step, d.task.operatorId)
          : d.move
            ? await d.move(step)
            : "⚠️ No puedo mover citas en tu negocio.";
    } else if (step.kind === "message")
      // El tope por plan se vuelve a revisar al ejecutar.
      result =
        messages > MAX_MESSAGE_STEPS
          ? `⚠️ No le escribí a *${step.alias}*: máximo ${MAX_MESSAGE_STEPS} mensajes a clientes por plan.`
          : d.message
            ? await d.message(step)
            : `⚠️ No le escribí a *${step.alias}*: los mensajes a clientes no están activados en tu negocio.`;
    else if (step.kind === "event")
      result = d.calendar
        ? await d.calendar.createEvent(step)
        : `📅 El calendario ya no está conectado; no agendé *${step.title}*.`;
    else {
      const problem = memoryProblem(step.subject, step.fact);
      result = problem ?? (await saveMemory(d, step.subject, step.fact));
      // «Recuerda Anticipo | 30 % del total» también deja ese anticipo como
      // el de la cuenta (D27); lo escribe el worker con `setDeposit`.
      const habit = problem ? null : depositHabit(step.subject, step.fact);
      if (habit && d.setDeposit && result.startsWith("🧠"))
        result =
          `${result} ${await d.setDeposit(habit, d.task.operatorId)}`.trim();
      // «Recuerda Citas sin confirmar | avisarme 2 h antes…» también deja el
      // aviso de la cuenta (D30); lo escribe el worker.
      const hours = problem ? null : unconfirmedHabit(step.subject, step.fact);
      if (hours !== null && d.setUnconfirmedAlert && result.startsWith("🧠"))
        result =
          `${result} ${await d.setUnconfirmedAlert(hours, d.task.operatorId)}`.trim();
    }
    const state = failed(result) ? "failed" : "done";
    // Aunque la invitación quede pendiente (resultado con ⚠️), el cobro
    // nuevo ya está vivo: lo decide su estado (`withReplacedCancelled`).
    if (chargeId && plan)
      result = await withReplacedCancelled(d, plan.planId, chargeId, result);
    results.push({
      n: step.n,
      state,
      result,
      ...(chargeId ? { chargeId } : {}),
    });
  }
  return results;
}

/** Estados del cobro nuevo que sí reemplazan al anterior (D32). */
const KEPT_ALIVE = new Set(["offered", "sending", "pending", "unknown"]);

/**
 * D32: si el cobro de este paso quedó vivo (no fue el reintento de una cita
 * que ya tenía cobro, D24), cancela el que dejó el plan corregido para el
 * mismo paciente y lo agrega al resultado en una línea corta.
 */
async function withReplacedCancelled(
  d: Pick<AssistantDeps, "assistant" | "store" | "task" | "now">,
  planId: string,
  chargeId: string,
  result: string,
): Promise<string> {
  const kept = await d.store.get(chargeId).catch(() => null);
  if (!kept || !KEPT_ALIVE.has(kept.status)) return result;
  const lines = await cancelReplacedCharges({
    assistant: d.assistant,
    store: d.store,
    operatorId: d.task.operatorId,
    planId,
    kept,
    now: d.now(),
  });
  return lines.length > 0 ? `${result}\n${lines.join("\n")}` : result;
}

async function saveMemory(
  d: Pick<AssistantDeps, "now" | "task" | "assistant">,
  subject: string,
  fact: string,
): Promise<string> {
  const now = d.now();
  const id = createHash("sha256")
    .update(JSON.stringify(["memory", d.task.id, subject, fact]))
    .digest("hex")
    .slice(0, 16);
  const saved = await d.assistant.remember(
    { id, subject: subject.trim(), fact: fact.trim() },
    d.task.operatorId,
    now,
  );
  return saved === "saved"
    ? `🧠 Lo recordaré: *${subject.trim()}*, ${fact.trim()}.`
    : "Memoria llena; borra hechos con Olvida ID antes de agregar más.";
}
