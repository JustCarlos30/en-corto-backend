// Composición de /v1 planes, cobros y agenda: abre los stores del consultorio
// de quien llama (cuenta propia → `forBusiness`; operadora fija → plataforma)
// y los memoriza por consultorio. main.ts solo llama a `composePlansCharges`.
//
// Invariante: el api nunca escribe `payment_charges` (rol de Atlas y prueba de
// contrato). Los stores de cobros que reciben las rutas son de solo lectura:
// proponer un plan escribe solo `assistant_plans` y cancelar se encola en
// `app_charge_requests` para el worker.
import type {
  AssistantStore,
  ChargeRequestQueue,
  EventOutbox,
  PatientDirectory,
  PatientWindow,
  PaymentStore,
} from "@encorto/application";
import type { AgendaDeps } from "../routes/agenda.js";
import type { ChargesDeps } from "../routes/charges.js";
import type { PlansDeps } from "../routes/plans.js";

type Stores = {
  openPaymentStore(): Promise<PaymentStore>;
  openAssistantStore(): Promise<AssistantStore>;
  openPatientDirectory(): Promise<PatientDirectory>;
  openChargeRequests(): Promise<ChargeRequestQueue>;
};

export type PlansChargesOptions = {
  /** `connectTemplateStore(...)`: stores de la plataforma y `forBusiness`. */
  mongo: Stores & { forBusiness(businessId: string): Stores };
  /** businessId de la plataforma (operadoras fijas). */
  platformBusinessId: string;
  /** Outbox de eventos (`plan.created`, `plan.updated`). */
  events?: EventOutbox;
  /** Calendario conectado que acepta citas (pasos `Evento`). */
  calendar?: PlansDeps["calendar"];
  /** Espera de approve y cancel a que el worker ejecute (ms). */
  approvalWaitMs?: number;
  /**
   * Ventana de 24 h de WhatsApp con los pacientes de un consultorio
   * (`mongo.patientWindow`, solo lectura de `patient_inbox`). Sin esto, los
   * pasos `Mensaje` se rechazan: no están activados.
   */
  patientWindow?: (businessId: string) => PatientWindow;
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

/** Lo que el api puede hacer con cobros: leer. */
const READS = new Set<PropertyKey>(["get", "list", "patients", "allPatients"]);

/**
 * PaymentStore de solo lectura: cualquier método que no sea de lectura falla
 * aquí, antes de llegar a Mongo (defensa además del rol de Atlas).
 */
export function readOnlyPayments(
  store: PaymentStore,
  /** Escrituras permitidas que no tocan payment_charges (p. ej. `savePatient`). */
  allow: readonly (keyof PaymentStore)[] = [],
): PaymentStore {
  return new Proxy(store, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (
        typeof value !== "function" ||
        READS.has(key) ||
        allow.includes(key as keyof PaymentStore)
      )
        return value;
      return () => {
        throw new Error(`api: payment_charges is read-only (${String(key)})`);
      };
    },
  });
}

export function composePlansCharges(o: PlansChargesOptions): {
  plans: PlansDeps;
  charges: ChargesDeps;
  agenda: AgendaDeps;
} {
  const { patientWindow } = o;
  const scope = (businessId: string) =>
    businessId === o.platformBusinessId
      ? o.mongo
      : o.mongo.forBusiness(businessId);
  const payments = memo(async (id) =>
    readOnlyPayments(await scope(id).openPaymentStore()),
  );
  const assistants = memo((id) => scope(id).openAssistantStore());
  const directories = memo((id) => scope(id).openPatientDirectory());
  const requests = memo((id) => scope(id).openChargeRequests());
  const patientIds = async (businessId: string) => {
    const directory = await directories(businessId);
    return (phones: readonly string[]) => directory.idsByPhone(phones);
  };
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
      ...(patientWindow
        ? { messages: async (businessId: string) => patientWindow(businessId) }
        : {}),
      ...(o.approvalWaitMs !== undefined
        ? { approvalWaitMs: o.approvalWaitMs }
        : {}),
    },
    charges: {
      open: payments,
      patientIds,
      requests,
      ...(o.approvalWaitMs !== undefined ? { waitMs: o.approvalWaitMs } : {}),
    },
    agenda: { open: payments, patientIds },
  };
}
