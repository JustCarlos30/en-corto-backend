import type { Collection, Db } from "mongodb";
import type { ChargeDoc, EventDoc, PatientDoc, Scope } from "./documents.js";

// Colecciones del alcance de pagos y clave de persistencia por negocio/modo.
export type PaymentContext = {
  scope: Scope;
  charges: Collection<ChargeDoc>;
  events: Collection<EventDoc>;
  patients: Collection<PatientDoc>;
  key: (id: string) => string;
};

export function paymentCollections(db: Db, scope: Scope): PaymentContext {
  return {
    scope,
    charges: db.collection<ChargeDoc>("payment_charges"),
    events: db.collection<EventDoc>("payment_events"),
    patients: db.collection<PatientDoc>("payment_patients"),
    key: (id: string) => JSON.stringify([scope.businessId, scope.mode, id]),
  };
}

// Índices de cargos, eventos y pacientes; el orden de creación se conserva.
export async function ensurePaymentIndexes({
  charges,
  events,
  patients,
}: PaymentContext): Promise<void> {
  await Promise.all([
    charges.createIndex(
      { businessId: 1, mode: 1, transactionKey: 1 },
      {
        unique: true,
        partialFilterExpression: { transactionKey: { $type: "string" } },
      },
    ),
    charges.createIndex(
      { businessId: 1, mode: 1, evidenceKey: 1 },
      {
        unique: true,
        partialFilterExpression: { evidenceKey: { $type: "string" } },
      },
    ),
    charges.createIndex({ businessId: 1, mode: 1, status: 1, nextCheck: 1 }),
    charges.createIndex({
      businessId: 1,
      mode: 1,
      reminderState: 1,
      reminderAt: 1,
    }),
    charges.createIndex({ businessId: 1, mode: 1, notification: 1 }),
    // Lista de cobros de la API v1 (más reciente primero, por cursor).
    charges.createIndex({ businessId: 1, mode: 1, appointmentAt: -1, _id: 1 }),
    events.createIndex({ businessId: 1, mode: 1, status: 1, dueAt: 1 }),
    events.createIndex({ businessId: 1, mode: 1, transactionId: 1 }),
    patients.createIndex({ businessId: 1, mode: 1, aliasKey: 1 }),
    // BAJA en todos los consultorios y ventana de 24 h de un paciente sin
    // cita abierta: por teléfono, sin consultorio.
    patients.createIndex({ mode: 1, phone: 1, updatedAt: -1 }),
    // Flujo de cita: cita abierta por teléfono y recordatorios de asistencia.
    charges.createIndex(
      { mode: 1, "patient.phone": 1, "flow.updatedAt": -1 },
      { partialFilterExpression: { "flow.step": { $type: "string" } } },
    ),
  ]);
}
