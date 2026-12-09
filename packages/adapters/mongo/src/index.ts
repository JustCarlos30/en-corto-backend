import type {
  BusinessAuthStore,
  BusinessUsage,
  ClaimChatTemplate,
  JobOutcome,
  OperatorChatStore,
  TemplateJob,
  TemplateStore,
  TestMode,
  TestReplyStore,
} from "@yacayo/application";
import type { PaymentStore } from "@yacayo/application";
import type { Collection } from "mongodb";
import { openBusinessAuthStore } from "./business-access.js";
import { createTemplateClient } from "./live-mongo.js";
import { openOperatorChatStore } from "./operator-chat.js";
import { openPaymentStore } from "./payments.js";
import { openTestReplyStore } from "./test-replies.js";

type Tenant = { businessId: string; mode: TestMode };
type StoredJob = Omit<TemplateJob, "createdAt" | "updatedAt"> & {
  _id: string;
  businessId?: string;
  createdAt: string | Date;
  updatedAt: string | Date;
};

function publicJob(job: StoredJob | null): TemplateJob | null {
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

function templateStore(
  collection: Collection<StoredJob>,
  tenant?: Tenant,
): TemplateStore {
  const scope = tenant ?? { businessId: { $exists: false } };
  const key = (id: string) =>
    tenant ? JSON.stringify([tenant.businessId, tenant.mode, id]) : id;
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
    const collection = db.collection<StoredJob>(
      configuredTenant ? "tenant_template_jobs" : "template_jobs",
    );
    await collection.createIndex({
      ...(configuredTenant ? { businessId: 1 as const } : {}),
      mode: 1,
      status: 1,
      createdAt: 1,
      _id: 1,
    });
    let replies: Promise<TestReplyStore> | undefined;
    let auth: Promise<BusinessAuthStore> | undefined;
    let chat: Promise<OperatorChatStore> | undefined;
    return {
      openPaymentStore: () => {
        if (!configuredTenant) throw new Error("Business required");
        return openPaymentStore(db, configuredTenant);
      },
      store: templateStore(collection, configuredTenant),
      claimChatTemplateById: async (id, at) => {
        if (!configuredTenant) return null;
        return publicJob(
          await collection.findOneAndUpdate(
            {
              ...configuredTenant,
              _id: JSON.stringify([
                configuredTenant.businessId,
                configuredTenant.mode,
                id,
              ]),
              id,
              status: "queued",
            },
            { $set: { status: "processing", updatedAt: new Date(at) } },
            { returnDocument: "after", includeResultMetadata: false },
          ),
        );
      },
      openOperatorChatStore: () => {
        if (!configuredTenant)
          return Promise.reject(new Error("Business scope required"));
        chat ??= (async () => {
          // Auth owns the grant indexes; both stores share the same session records.
          auth ??= openBusinessAuthStore(
            db,
            configuredTenant.businessId,
            configuredTenant.mode,
          ).catch((error: unknown) => {
            auth = undefined;
            throw error;
          });
          await auth;
          return openOperatorChatStore(
            db,
            configuredTenant.businessId,
            configuredTenant.mode,
          );
        })().catch((error: unknown) => {
          chat = undefined;
          throw error;
        });
        return chat;
      },
      openReplyStore: () => {
        replies ??= openTestReplyStore(db, configuredTenant).catch(
          (error: unknown) => {
            replies = undefined;
            throw error;
          },
        );
        return replies;
      },
      openBusinessAuthStore: () => {
        if (!configuredTenant) {
          return Promise.reject(new Error("Business scope required"));
        }
        auth ??= openBusinessAuthStore(
          db,
          configuredTenant.businessId,
          configuredTenant.mode,
        ).catch((error: unknown) => {
          auth = undefined;
          throw error;
        });
        return auth;
      },
      usage: async () => {
        const scope = configuredTenant ?? { businessId: { $exists: false } };
        const [jobs, accepted, replies] = await Promise.all([
          collection.countDocuments(scope),
          collection.countDocuments({ ...scope, status: "accepted" }),
          db
            .collection(
              configuredTenant ? "tenant_test_replies" : "test_replies",
            )
            .countDocuments(scope),
        ]);
        return { templateRequests: jobs, acceptedTemplates: accepted, replies };
      },
      close: () => client.close(),
    };
  } catch {
    await client.close().catch(() => undefined);
    // Driver errors may contain the connection URI/credentials.
    throw new Error("Could not initialize template store");
  }
}
