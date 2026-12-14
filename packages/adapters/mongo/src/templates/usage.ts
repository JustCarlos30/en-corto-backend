import type { BusinessUsage } from "@encorto/application";
import type { Collection, Db } from "mongodb";
import type { StoredJob, Tenant } from "./documents.js";

// Conteos de uso del alcance: plantillas solicitadas, aceptadas y respuestas.
export async function templateUsage(
  db: Db,
  collection: Collection<StoredJob>,
  tenant?: Tenant,
): Promise<BusinessUsage> {
  const scope = tenant ?? { businessId: { $exists: false } };
  const [jobs, accepted, replies] = await Promise.all([
    collection.countDocuments(scope),
    collection.countDocuments({ ...scope, status: "accepted" }),
    db
      .collection(tenant ? "tenant_test_replies" : "test_replies")
      .countDocuments(scope),
  ]);
  return { templateRequests: jobs, acceptedTemplates: accepted, replies };
}
