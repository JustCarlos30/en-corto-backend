import type {
  ClaimChatTemplate,
  JobOutcome,
  TemplateJob,
  TemplateStore,
  TestMode,
} from "@encorto/application";
import type { Collection } from "mongodb";
import { type StoredJob, type Tenant, publicJob } from "./documents.js";

// Clave de persistencia: con negocio se aísla por negocio, modo e id.
const tenantKey = (tenant: Tenant, id: string) =>
  JSON.stringify([tenant.businessId, tenant.mode, id]);

export function templateStore(
  collection: Collection<StoredJob>,
  tenant?: Tenant,
): TemplateStore {
  const scope = tenant ?? { businessId: { $exists: false } };
  const key = (id: string) => (tenant ? tenantKey(tenant, id) : id);
  return {
    async insert(job: TemplateJob): Promise<void> {
      // Never persist a caller-supplied businessId or persistence key.
      await collection.insertOne({
        _id: key(job.id),
        id: job.id,
        template: job.template,
        mode: tenant?.mode ?? job.mode,
        status: job.status,
        createdAt: tenant ? new Date(job.createdAt) : job.createdAt,
        updatedAt: tenant ? new Date(job.updatedAt) : job.updatedAt,
        ...(job.operatorId === undefined ? {} : { operatorId: job.operatorId }),
        ...(job.preview === undefined ? {} : { preview: job.preview }),
        ...(job.providerMessageId === undefined
          ? {}
          : { providerMessageId: job.providerMessageId }),
        ...(tenant ?? {}),
      });
    },
    async get(id: string): Promise<TemplateJob | null> {
      return publicJob(await collection.findOne({ _id: key(id), ...scope }));
    },
    async claim(mode: TestMode, at: string): Promise<TemplateJob | null> {
      if (tenant && mode !== tenant.mode) return null;
      return publicJob(
        await collection.findOneAndUpdate(
          { mode, status: "queued", ...scope },
          {
            $set: {
              status: "processing",
              updatedAt: tenant ? new Date(at) : at,
              ...(tenant ?? {}),
            },
          },
          {
            sort: { createdAt: 1, _id: 1 },
            returnDocument: "after",
            includeResultMetadata: false,
          },
        ),
      );
    },
    async finish(id: string, outcome: JobOutcome, at: string): Promise<void> {
      await collection.updateOne(
        { _id: key(id), status: "processing", ...scope },
        {
          $set: {
            status: outcome.status,
            ...(outcome.status === "accepted"
              ? { providerMessageId: outcome.providerMessageId }
              : {}),
            ...(outcome.status === "previewed"
              ? { preview: outcome.preview }
              : {}),
            updatedAt: tenant ? new Date(at) : at,
            ...(tenant ?? {}),
          },
        },
      );
    },
  };
}

// Reclamo directo de una plantilla de chat por id (solo con negocio).
export function claimChatTemplateById(
  collection: Collection<StoredJob>,
  tenant?: Tenant,
): ClaimChatTemplate {
  return async (id, at) => {
    if (!tenant) return null;
    return publicJob(
      await collection.findOneAndUpdate(
        {
          ...tenant,
          _id: tenantKey(tenant, id),
          id,
          status: "queued",
        },
        { $set: { status: "processing", updatedAt: new Date(at) } },
        { returnDocument: "after", includeResultMetadata: false },
      ),
    );
  };
}
