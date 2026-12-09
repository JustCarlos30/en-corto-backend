import type { Collection, Db } from "mongodb";
import type { StoredJob, Tenant } from "./documents.js";

// Colección de trabajos de plantilla (con o sin negocio) y su índice de reclamo FIFO.
export async function templateJobs(
  db: Db,
  tenant?: Tenant,
): Promise<Collection<StoredJob>> {
  const collection = db.collection<StoredJob>(
    tenant ? "tenant_template_jobs" : "template_jobs",
  );
  await collection.createIndex({
    ...(tenant ? { businessId: 1 as const } : {}),
    mode: 1,
    status: 1,
    createdAt: 1,
    _id: 1,
  });
  return collection;
}
