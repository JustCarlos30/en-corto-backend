import {
  createKapsoTemplateSender,
  kapsoChatScope,
  operatorDirectory,
} from "@yacayo/adapter-kapso";
import { connectTemplateStore } from "@yacayo/adapter-mongo";
import { processNextOperatorCommand } from "@yacayo/application";
import { readWorkerConfig } from "@yacayo/config";
import {
  createOperatorReply,
  processNextBusinessLogin,
} from "./business-access.js";
import { runWorker } from "./index.js";
import { createPaymentFlows } from "./payments.js";

async function main() {
  const cfg = readWorkerConfig(process.env);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const business = cfg.business;
  const mongo = await connectTemplateStore(cfg.mongoUri, business);
  try {
    const sender =
      cfg.mode === "live" && cfg.kapso
        ? createKapsoTemplateSender(cfg.kapso)
        : null;
    const authStore = business && (await mongo.openBusinessAuthStore());
    const chat = business && (await mongo.openOperatorChatStore());
    const directory =
      business &&
      operatorDirectory(
        business.businessId,
        business.phoneNumberId,
        business.phones,
      );
    const reply = business && createOperatorReply(business);
    const paymentFlows =
      cfg.payments && reply && directory
        ? createPaymentFlows(cfg, await mongo.openPaymentStore(), reply, (id) =>
            directory.has(id),
          )
        : undefined;
    const patientScope =
      business && cfg.testRecipient
        ? kapsoChatScope(business.phoneNumberId, cfg.testRecipient, cfg.mode)
        : undefined;
    const replies = patientScope ? await mongo.openReplyStore() : undefined;
    await runWorker({
      store: mongo.store,
      mode: cfg.mode,
      sender,
      templatesEnabled:
        !business && (cfg.mode === "preview" || Boolean(sender)),
      ...(business && chat && directory && reply
        ? {
            processChat: () =>
              processNextOperatorCommand({
                chat,
                ...(paymentFlows ? { operation: paymentFlows.operation } : {}),
                mode: cfg.mode,
                templates: mongo.store,
                claimTemplate: mongo.claimChatTemplateById,
                sender,
                hasPatient: cfg.mode === "preview" || Boolean(sender),
                hasOperator: (id: string) => directory.has(id),
                usage: mongo.usage,
                latestReply: () =>
                  patientScope && replies
                    ? replies.latest(patientScope)
                    : Promise.resolve(null),
                reply,
                now: () => new Date(),
              }),
          }
        : {}),
      ...(business && authStore
        ? { processLogin: () => processNextBusinessLogin(authStore, business) }
        : {}),
      ...(paymentFlows ? { processPayments: paymentFlows.maintain } : {}),
      pollMs: cfg.pollMs,
      signal: controller.signal,
      onError: () => console.error("Worker processing failed"),
    });
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    await mongo.close();
  }
}

void main().catch(() => {
  console.error("Worker stopped unexpectedly");
  process.exitCode = 1;
});
