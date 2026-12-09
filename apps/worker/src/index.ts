import { setTimeout as sleep } from "node:timers/promises";
import {
  type TemplateSender,
  type TemplateStore,
  type TestMode,
  processNextTemplate,
} from "@yacayo/application";

export interface WorkerDependencies {
  store: TemplateStore;
  mode: TestMode;
  sender: TemplateSender | null;
  processLogin?: () => Promise<boolean>;
  processChat?: () => Promise<boolean>;
  processPayments?: () => Promise<void>;
  templatesEnabled?: boolean;
  pollMs: number;
  signal: AbortSignal;
  now?: () => string;
  onError?: () => void;
}

export async function runWorker(deps: WorkerDependencies): Promise<void> {
  if (!Number.isFinite(deps.pollMs) || deps.pollMs < 1) {
    throw new Error("Invalid worker polling configuration");
  }
  while (!deps.signal.aborted) {
    const work = [];
    if (deps.processLogin) work.push(deps.processLogin());
    if (deps.processChat) work.push(deps.processChat());
    if (deps.processPayments) work.push(deps.processPayments());
    if (deps.templatesEnabled !== false)
      work.push(
        processNextTemplate(
          deps.store,
          deps.mode,
          deps.sender,
          deps.now ?? (() => new Date().toISOString()),
        ),
      );
    for (const task of await Promise.allSettled(work)) {
      if (task.status === "rejected") deps.onError?.();
    }
    // Always wait, including after failures. Claimed ambiguous jobs are never requeued here.
    try {
      await sleep(deps.pollMs, undefined, { signal: deps.signal });
    } catch (error) {
      if (deps.signal.aborted) return;
      throw error;
    }
  }
}
