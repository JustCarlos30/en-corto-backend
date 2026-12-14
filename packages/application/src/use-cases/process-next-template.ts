import type { TestMode } from "@encorto/domain";
import type { TemplateSender } from "../ports/template-sender.js";
import type { TemplateStore } from "../ports/template-store.js";
import { templateOutcome } from "./template-outcome.js";

export async function processNextTemplate(
  store: TemplateStore,
  mode: TestMode,
  sender: TemplateSender | null,
  now: () => string,
): Promise<boolean> {
  if (mode === "live" && sender === null) {
    throw new Error("El modo live requiere un sender configurado.");
  }

  const job = await store.claim(mode, now());
  if (job === null) return false;

  const outcome = await templateOutcome(job.template, mode, sender);
  await store.finish(job.id, outcome, now());
  return true;
}
