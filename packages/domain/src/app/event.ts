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
  | "chat.message"
  | "patient.alert";

export const APP_EVENT_TYPES: readonly AppEventType[] = [
  "bank.updated",
  "charge.updated",
  "payment.verified",
  "plan.created",
  "plan.updated",
  "chat.message",
  "patient.alert",
];

/**
 * Qué pasó en el flujo de cita del paciente que la operadora debe saber
 * (antes solo le llegaba como texto libre por WhatsApp):
 * - `payment_sent`: eligió cómo pagar y ya se le mandó el cobro CoDi;
 * - `payment_failed`: no se pudo generar el QR o pey rechazó el cobro (no se
 *   cobró nada);
 * - `payment_unknown`: no se sabe si el cobro llegó a pey (no repetirlo);
 * - `patient_message`: el paciente escribió algo que el bot no atiende;
 * - `move_requested`: quiere cambiar su cita (con `planId` si quedó un plan
 *   «Mover cita» por aprobar; sin él, hay que escribirle);
 * - `move_released`: el cambio venció o se rechazó; la cita sigue igual;
 * - `attendance_confirmed`: confirmó que viene;
 * - `patient_unreachable`: un aviso automático (invitación, recordatorio,
 *   comprobante, cambio de cita) no salió porque el paciente no ha escrito en
 *   las últimas 24 h y no hay plantilla aprobada para ese aviso;
 * - `payment_unanswered`: el cobro CoDi venció sin pagarse y el cliente eligió
 *   «Pagar después», no contestó al aviso de vencimiento ni a su único
 *   recordatorio, o ya pidió el máximo de códigos nuevos (D29): ella decide
 *   si recordarle, cancelarlo o dejarlo;
 * - `appointment_unconfirmed`: la cita sigue sin confirmar a las horas que
 *   ella eligió (D30): decide si recordarle, liberar el espacio o dejarla así.
 *   Lleva `alias` y `appointmentAt` para el texto del push.
 */
export type PatientAlertKind =
  | "payment_sent"
  | "payment_failed"
  | "payment_unknown"
  | "patient_message"
  | "move_requested"
  | "move_released"
  | "attendance_confirmed"
  | "patient_unreachable"
  | "payment_unanswered"
  | "appointment_unconfirmed";

export const PATIENT_ALERT_KINDS: readonly PatientAlertKind[] = [
  "payment_sent",
  "payment_failed",
  "payment_unknown",
  "patient_message",
  "move_requested",
  "move_released",
  "attendance_confirmed",
  "patient_unreachable",
  "payment_unanswered",
  "appointment_unconfirmed",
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
  "chat.message": {
    messageId: string;
    role: "operadora" | "asistente";
    /**
     * false = solo SSE, sin push: el aviso de cita sin confirmar (D30) ya
     * manda su propio push (`patient.alert`).
     */
    push?: false;
  };
  /** Flujo de cita: solo el cobro, el tipo y, si lo hay, el plan. */
  "patient.alert": {
    chargeId: string;
    kind: PatientAlertKind;
    planId?: string;
    /** Solo `appointment_unconfirmed` (D30): alias del cliente y hora de la cita. */
    alias?: string;
    appointmentAt?: string;
  };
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
