import type { TemplateJob, TestMode } from "@encorto/application";

// Documento persistido de plantillas y su proyección pública.
export type Tenant = { businessId: string; mode: TestMode };
export type StoredJob = Omit<TemplateJob, "createdAt" | "updatedAt"> & {
  _id: string;
  businessId?: string;
  createdAt: string | Date;
  updatedAt: string | Date;
};

export function publicJob(job: StoredJob | null): TemplateJob | null {
  if (!job) return null;
  return {
    id: job.id,
    template: job.template,
    mode: job.mode,
    status: job.status,
    createdAt:
      job.createdAt instanceof Date
        ? job.createdAt.toISOString()
        : job.createdAt,
    updatedAt:
      job.updatedAt instanceof Date
        ? job.updatedAt.toISOString()
        : job.updatedAt,
    ...(job.operatorId === undefined ? {} : { operatorId: job.operatorId }),
    ...(job.preview === undefined ? {} : { preview: job.preview }),
    ...(job.providerMessageId === undefined
      ? {}
      : { providerMessageId: job.providerMessageId }),
  };
}
