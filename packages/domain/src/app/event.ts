// Eventos que la app recibe por SSE (/v1/events) y por push. Los publica quien
// cambia el estado (api o worker) en el outbox de Mongo; ver DECISIONS.md (D4).
import type { PaymentStatus } from "../payments/charge.js";

export type AppEventType =
  // Registro de la CLABE en pey (worker): la app recarga GET /v1/me.
  | "bank.updated"
  | "charge.updated"
  | "payment.verified"
  | "plan.created"
  | "plan.updated"
  | "chat.message";

export const APP_EVENT_TYPES: readonly AppEventType[] = [
  "bank.updated",
  "charge.updated",
  "payment.verified",
  "plan.created",
  "plan.updated",
  "chat.message",
];

/** Datos mínimos de cada evento: IDs y estado, nunca teléfonos ni CLABE. */
export type AppEventData = {
  /** Nuevo estado del registro de la CLABE; el motivo se lee en GET /v1/me. */
  "bank.updated": {
    status:
      | "por-registrar"
      | "registrando"
      | "pendiente"
      | "activa"
      | "rechazada"
      | "pendiente-manual";
  };
  "charge.updated": { chargeId: string; status: PaymentStatus };
  /** «¡Ya cayó!»: solo con pago confirmado por pey (webhook firmado + conciliación). */
  "payment.verified": {
    chargeId: string;
    amountMinor: number;
    alias: string;
    verifiedAt: string;
  };
  "plan.created": { planId: string; steps: number; expiresAt: string };
  /** Aprobado (y ejecutado), rechazado o vencido: la app recarga ese plan. */
  "plan.updated": {
    planId: string;
    status: "pending" | "done" | "rejected" | "expired";
  };
  "chat.message": { messageId: string; role: "operadora" | "asistente" };
};

export type AppEvent<T extends AppEventType = AppEventType> = {
  [K in T]: {
    /** Cursor monotónico y opaco para el cliente (`Last-Event-ID`). */
    id: string;
    businessId: string;
    /** Destinataria; undefined = todas las operadoras del consultorio. */
    operatorId?: string;
    type: K;
    at: string;
    data: AppEventData[K];
  };
}[T];

export const isAppEventType = (value: unknown): value is AppEventType =>
  typeof value === "string" &&
  (APP_EVENT_TYPES as readonly string[]).includes(value);
