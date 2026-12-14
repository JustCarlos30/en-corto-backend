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
  /** Confirmaciones de «Vincular Google» por enviar (ADR 0020). */
  processWebLogin?: () => Promise<boolean>;
  processChat?: () => Promise<boolean>;
  /** Mensajes al asistente desde la app (DECISIONS.md, D6). */
  processAppChat?: () => Promise<boolean>;
  processPayments?: () => Promise<void>;
  /** Push de la app por Expo desde el outbox (DECISIONS.md, D5). */
  processPush?: () => Promise<void>;
  /** Registro de CLABE en pey (compose/bank.ts). */
  processBanks?: () => Promise<boolean>;
  /** Códigos para entrar a la app por WhatsApp (DECISIONS.md, D2). */
  processOtp?: () => Promise<boolean>;
  templatesEnabled?: boolean;
  pollMs: number;
  signal: AbortSignal;
  now?: () => string;
  onError?: () => void;
}

// Bucle del worker: lanza las tareas activas en paralelo y espera pollMs.
export async function runWorker(deps: WorkerDependencies): Promise<void> {
  if (!Number.isFinite(deps.pollMs) || deps.pollMs < 1) {
    throw new Error("Invalid worker polling configuration");
  }
  while (!deps.signal.aborted) {
    const work = [];
    if (deps.processWebLogin) work.push(deps.processWebLogin());
    if (deps.processChat) work.push(deps.processChat());
    if (deps.processAppChat) work.push(deps.processAppChat());
    if (deps.processPayments) work.push(deps.processPayments());
    if (deps.processPush) work.push(deps.processPush());
    if (deps.processBanks) work.push(deps.processBanks());
    if (deps.processOtp) work.push(deps.processOtp());
    if (deps.templatesEnabled !== false) work.push(processTemplates(deps));
    for (const task of await Promise.allSettled(work)) {
      if (task.status === "rejected") deps.onError?.();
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
