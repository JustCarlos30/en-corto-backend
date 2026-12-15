import type {
  AssistantStore,
  BusinessAuthStore,
  ChargeRequestQueue,
  ChargeRequestWorker,
  ConnectionCloseQueue,
  ConnectionReturnStore,
  ConnectionStore,
  OperatorChatStore,
  PatientDirectory,
  PaymentHistory,
  PaymentStore,
  SoulStore,
  TestReplyStore,
} from "@encorto/application";
import type { Db } from "mongodb";
import { openBusinessMemory } from "./assistant/memory.js";
import { openBusinessSoul } from "./assistant/soul.js";
import { openAssistantStore } from "./assistant/store.js";
import { openBusinessAuthStore } from "./business-access/store.js";
import { openConnectionStore } from "./connections/store.js";
import { openOperatorChatStore } from "./operator-chat/store.js";
import { openChargeRequests } from "./payments/charge-requests.js";
import {
  openPatientDirectory,
  openPaymentHistory,
} from "./payments/directory.js";
import { openPaymentStore } from "./payments/store.js";
import type { Tenant } from "./templates/documents.js";
import { openTestReplyStore } from "./test-replies.js";

// Aperturas perezosas y memoizadas de los stores secundarios; un fallo permite reintentar.
export function scopedStores(db: Db, tenant?: Tenant) {
  let replies: Promise<TestReplyStore> | undefined;
  let auth: Promise<BusinessAuthStore> | undefined;
  let chat: Promise<OperatorChatStore> | undefined;
  return {
    openPaymentStore: (): Promise<PaymentStore> => {
      if (!tenant) throw new Error("Business required");
      return openPaymentStore(db, tenant);
    },
    /** Pacientes con id opaco (API v1). */
    openPatientDirectory: (): Promise<PatientDirectory> => {
      if (!tenant) throw new Error("Business required");
      return openPatientDirectory(db, tenant);
    },
    /** Pagos verificados por pey (API v1). */
    openPaymentHistory: (): Promise<PaymentHistory> => {
      if (!tenant) throw new Error("Business required");
      return openPaymentHistory(db, tenant);
    },
    /**
     * Pedidos de la app sobre cobros (`app_charge_requests`): el api encola
     * cancelar y el worker lo ejecuta (el api no escribe cobros).
     */
    openChargeRequests: (): Promise<
      ChargeRequestQueue & ChargeRequestWorker
    > => {
      if (!tenant) throw new Error("Business required");
      return openChargeRequests(db, tenant);
    },
    openAssistantStore: (): Promise<AssistantStore> => {
      if (!tenant) throw new Error("Business required");
      return openAssistantStore(db, tenant);
    },
    /** Memoria del negocio para el panel: solo business_memory. */
    openBusinessMemory: (): Promise<
      Pick<AssistantStore, "recall" | "forget">
    > => {
      if (!tenant) throw new Error("Business required");
      return openBusinessMemory(db, tenant);
    },
    openConnectionStore: (): Promise<
      ConnectionStore & ConnectionCloseQueue & ConnectionReturnStore
    > => {
      if (!tenant) throw new Error("Business required");
      return openConnectionStore(db, tenant);
    },
    /** Alma del equipo (business_soul, D18); no crea índices. */
    openBusinessSoul: (): Promise<SoulStore> => {
      if (!tenant) return Promise.reject(new Error("Business required"));
      return openBusinessSoul(db, tenant);
    },
    openOperatorChatStore: (): Promise<OperatorChatStore> => {
      if (!tenant) return Promise.reject(new Error("Business scope required"));
      chat ??= (async () => {
        // Auth owns the grant indexes; both stores share the same session records.
        auth ??= openBusinessAuthStore(
          db,
          tenant.businessId,
          tenant.mode,
        ).catch((error: unknown) => {
          auth = undefined;
          throw error;
        });
        await auth;
        return openOperatorChatStore(db, tenant.businessId, tenant.mode);
      })().catch((error: unknown) => {
        chat = undefined;
        throw error;
      });
      return chat;
    },
    openReplyStore: (): Promise<TestReplyStore> => {
      replies ??= openTestReplyStore(db, tenant).catch((error: unknown) => {
        replies = undefined;
        throw error;
      });
      return replies;
    },
    openBusinessAuthStore: (): Promise<BusinessAuthStore> => {
      if (!tenant) {
        return Promise.reject(new Error("Business scope required"));
      }
      auth ??= openBusinessAuthStore(db, tenant.businessId, tenant.mode).catch(
        (error: unknown) => {
          auth = undefined;
          throw error;
        },
      );
      return auth;
    },
  };
}
