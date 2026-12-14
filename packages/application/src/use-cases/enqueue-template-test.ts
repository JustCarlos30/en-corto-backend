import type { TemplateJob, TemplateName, TestMode } from "@encorto/domain";
import type { TemplateStore } from "../ports/template-store.js";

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
