// Composición de /v1 planes, cobros y agenda: abre los stores del consultorio
// de quien llama (cuenta propia → `forBusiness`; operadora fija → plataforma)
// y los memoriza por consultorio. main.ts solo llama a `composePlansCharges`.
import {
  type AssistantStore,
  type EventOutbox,
  type PaymentStore,
  appPatientId,
} from "@encorto/application";
import type { AgendaDeps } from "../routes/agenda.js";
import type { ChargesDeps } from "../routes/charges.js";
import type { PlansDeps } from "../routes/plans.js";

type Stores = {
  openPaymentStore(): Promise<PaymentStore>;
  openAssistantStore(): Promise<AssistantStore>;
};

export type PlansChargesOptions = {
  /** `connectTemplateStore(...)`: stores de la plataforma y `forBusiness`. */
  mongo: Stores & { forBusiness(businessId: string): Stores };
  /** businessId de la plataforma (operadoras fijas). */
  platformBusinessId: string;
  /** Secreto (32+ bytes) del id opaco de pacientes (`appPatientId`). */
  patientIdSecret: string;
  /** Outbox de eventos (`plan.created`, `charge.updated`). */
  events?: EventOutbox;
  /** Calendario conectado que acepta citas (pasos `Evento`). */
  calendar?: PlansDeps["calendar"];
  /** Espera de approve a que el worker ejecute (ms). */
  approvalWaitMs?: number;
};

/** Memoriza una apertura por llave; si falla, el siguiente intento reabre. */
function memo<T>(open: (key: string) => Promise<T>) {
  const cache = new Map<string, Promise<T>>();
  return (key: string) => {
    let value = cache.get(key);
    if (!value) {
      value = open(key);
      value.catch(() => cache.delete(key));
      cache.set(key, value);
    }
    return value;
  };
}

export function composePlansCharges(o: PlansChargesOptions): {
  plans: PlansDeps;
  charges: ChargesDeps;
  agenda: AgendaDeps;
} {
  if (o.patientIdSecret.length < 32)
    throw new Error("patientIdSecret must have at least 32 characters");
  const scope = (businessId: string) =>
    businessId === o.platformBusinessId
      ? o.mongo
      : o.mongo.forBusiness(businessId);
  const payments = memo((id) => scope(id).openPaymentStore());
  const assistants = memo((id) => scope(id).openAssistantStore());
  const patientId = (businessId: string, phone: string) =>
    appPatientId(o.patientIdSecret, businessId, phone);
  return {
    plans: {
      open: async (businessId) => {
        const [assistant, store] = await Promise.all([
          assistants(businessId),
          payments(businessId),
        ]);
        return { assistant, store };
      },
      ...(o.events ? { events: o.events } : {}),
      ...(o.calendar ? { calendar: o.calendar } : {}),
      ...(o.approvalWaitMs !== undefined
        ? { approvalWaitMs: o.approvalWaitMs }
        : {}),
    },
    charges: {
      open: payments,
      patientId,
      ...(o.events ? { events: o.events } : {}),
    },
    agenda: { open: payments, patientId },
  };
}
