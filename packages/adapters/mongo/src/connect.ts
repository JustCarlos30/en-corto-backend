import type {
  AssistantStore,
  BusinessAuthStore,
  BusinessUsage,
  ClaimChatTemplate,
  ConnectionStore,
  OperatorChatStore,
  PaymentStore,
  TemplateStore,
  TestMode,
  TestReplyStore,
} from "@yacayo/application";
import { createTemplateClient } from "./live-mongo.js";
import { scopedStores } from "./scoped-stores.js";
import { templateJobs } from "./templates/indexes.js";
import { claimChatTemplateById, templateStore } from "./templates/store.js";
import { templateUsage } from "./templates/usage.js";

type Tenant = { businessId: string; mode: TestMode };

// Punto de entrada del adaptador: conecta, prepara índices y expone los stores.
export async function connectTemplateStore(
  uri: string,
  tenant?: Tenant,
): Promise<{
  store: TemplateStore;
  openReplyStore: () => Promise<TestReplyStore>;
  openBusinessAuthStore: () => Promise<BusinessAuthStore>;
  openOperatorChatStore: () => Promise<OperatorChatStore>;
  claimChatTemplateById: ClaimChatTemplate;
  usage: () => Promise<BusinessUsage>;
  close: () => Promise<void>;
  openPaymentStore: () => Promise<PaymentStore>;
  openAssistantStore: () => Promise<AssistantStore>;
  openConnectionStore: () => Promise<ConnectionStore>;
}> {
  // Snapshot server configuration: later caller mutations cannot change scope.
  const configuredTenant = tenant
    ? { businessId: tenant.businessId, mode: tenant.mode }
    : undefined;
  if (
    configuredTenant &&
    (typeof configuredTenant.businessId !== "string" ||
      configuredTenant.businessId.length === 0 ||
      !["preview", "live"].includes(configuredTenant.mode))
  ) {
    throw new Error("Invalid business scope");
  }
  // Validate live configuration before any DNS resolution or connection.
  const client = createTemplateClient(uri, configuredTenant?.mode === "live");
  try {
    await client.connect();
    const db = client.db();
    const collection = await templateJobs(db, configuredTenant);
    return {
      ...scopedStores(db, configuredTenant),
      store: templateStore(collection, configuredTenant),
      claimChatTemplateById: claimChatTemplateById(
        collection,
        configuredTenant,
      ),
      usage: () => templateUsage(db, collection, configuredTenant),
      close: () => client.close(),
    };
  } catch {
    await client.close().catch(() => undefined);
    // Driver errors may contain the connection URI/credentials.
    throw new Error("Could not initialize template store");
  }
}
