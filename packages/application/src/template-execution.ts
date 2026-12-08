import {
  type JobOutcome,
  type TemplateJob,
  type TemplateName,
  type TestMode,
  templates,
} from "@yacayo/domain";
import type { TemplateSender, TemplateStore } from "./index.js";

export async function enqueueTemplateTest(
  store: TemplateStore,
  template: TemplateName,
  mode: TestMode,
  id: string,
  at: string,
  operatorId?: string,
): Promise<TemplateJob> {
  const job: TemplateJob = {
    id,
    template,
    mode,
    status: "queued",
    createdAt: at,
    updatedAt: at,
    ...(operatorId ? { operatorId } : {}),
  };
  await store.insert(job);
  return job;
}

export async function templateOutcome(
  template: TemplateName,
  mode: TestMode,
  sender: TemplateSender | null,
): Promise<JobOutcome> {
  if (mode === "preview")
    return { status: "previewed", preview: templates[template] };
  if (!sender) throw new Error("El modo live requiere un sender configurado.");
  try {
    return await sender.send(template);
  } catch {
    return { status: "unknown" };
  }
}
