import { setTimeout as sleep } from "node:timers/promises";
import type {
  TemplateSender,
  TemplateStore,
  TestMode,
} from "@encorto/application";
import { processTemplates } from "./tasks/templates.js";

export interface WorkerDependencies {
  store: TemplateStore;
  mode: TestMode;
  sender: TemplateSender | null;
  processChat?: () => Promise<boolean>;
  /** Mensajes al asistente desde la app (DECISIONS.md, D6). */
  processAppChat?: () => Promise<boolean>;
  processPayments?: () => Promise<void>;
  /** Push de la app por Expo desde el outbox (DECISIONS.md, D5). */
  processPush?: () => Promise<void>;
  /** Registro de CLABE en pey (compose/bank.ts). */
  processBanks?: () => Promise<boolean>;
  templatesEnabled?: boolean;
  pollMs: number;
  signal: AbortSignal;
  now?: () => string;
  /** Una tarea del ciclo falló: su nombre estable y el error (sin datos). */
  onError?: (task: WorkerTask, error: unknown) => void;
}

/** Nombre estable de cada tarea del ciclo, para el log. */
export type WorkerTask =
  | "chat"
  | "appChat"
  | "payments"
  | "push"
  | "banks"
  | "templates";

// Bucle del worker: lanza las tareas activas en paralelo y espera pollMs.
export async function runWorker(deps: WorkerDependencies): Promise<void> {
  if (!Number.isFinite(deps.pollMs) || deps.pollMs < 1) {
    throw new Error("Invalid worker polling configuration");
  }
  while (!deps.signal.aborted) {
    const work: [WorkerTask, Promise<unknown>][] = [];
    if (deps.processChat) work.push(["chat", deps.processChat()]);
    if (deps.processAppChat) work.push(["appChat", deps.processAppChat()]);
    if (deps.processPayments) work.push(["payments", deps.processPayments()]);
    if (deps.processPush) work.push(["push", deps.processPush()]);
    if (deps.processBanks) work.push(["banks", deps.processBanks()]);
    if (deps.templatesEnabled !== false)
      work.push(["templates", processTemplates(deps)]);
    const settled = await Promise.allSettled(work.map(([, p]) => p));
    for (const [i, task] of settled.entries()) {
      const name = work[i]?.[0];
      if (task.status === "rejected" && name) deps.onError?.(name, task.reason);
    }
    // Siempre espera, también tras fallos. Los trabajos ambiguos reclamados nunca se reencolan aquí.
    try {
      await sleep(deps.pollMs, undefined, { signal: deps.signal });
    } catch (error) {
      if (deps.signal.aborted) return;
      throw error;
    }
  }
}
