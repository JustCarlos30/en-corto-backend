// Comandos del asistente que escribe la operadora: Aprobar todo/1,3, Recuerda, Memoria, Olvida.
import { createHash } from "node:crypto";
import { executeOperation } from "../operations/execute.js";
import { prepareDrafts } from "../operations/handlers/drafts.js";
import { memoryProblem } from "../operations/memory.js";
import type { AssistantOperation, Operation } from "../operations/operation.js";
import type { AssistantDeps } from "./assistant-skills.js";
import { stepNumber } from "./conversation.js";

/** Comandos del asistente que la operadora escribe directamente. */
export async function executeAssistantOperation(
  d: AssistantDeps & {
    operation: AssistantOperation;
    /** Sin plan vigente, un «Sí» o «No» suelto contesta una pregunta del asistente. */
    converse?: (text: string) => Promise<string>;
  },
): Promise<string> {
  const op = d.operation;
  if (!(await d.allowed())) return "Sesión vencida. Escribe Entrar.";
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
    });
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
      // Reclamar sin ejecutar: el plan queda sin pasos pendientes, de forma atómica.
      const steps = await d.assistant.claimPlanSteps(
        d.task.operatorId,
        "all",
        d.now(),
      );
      if (steps.length === 0 && op.text && d.converse)
        return d.converse(op.text);
      return steps.length === 0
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
      const lines: string[] = [];
      for (const step of steps) {
        if (!(await d.allowed())) {
          lines.push("⚠️ Sesión vencida; los pasos restantes no se ejecutaron.");
          break;
        }
        let result: string;
        if (step.kind === "charge")
          result = await run({ kind: "approve", ids: [step.chargeId] });
        else if (step.kind === "chargeNew") {
          // El alta va antes en el mismo plan; si no se guardó, esto lo dice.
          const prepared = await prepareDrafts({
            entries: [step.entry],
            task: d.task,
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
        } else if (step.kind === "remind")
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
        else if (step.kind === "move")
          result = d.move
            ? await d.move(step)
            : "⚠️ No puedo mover citas en este consultorio.";
        else if (step.kind === "event")
          result = d.calendar
            ? await d.calendar.createEvent(step)
            : `📅 El calendario ya no está conectado; no agendé *${step.title}*.`;
        else {
          const problem = memoryProblem(step.subject, step.fact);
          result = problem ?? (await saveMemory(d, step.subject, step.fact));
        }
        lines.push(
          steps.length === 1 ? result : `${stepNumber(step.n)} ${result}`,
        );
      }
      return lines.join("\n");
    }
  }
}

async function saveMemory(
  d: AssistantDeps,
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
