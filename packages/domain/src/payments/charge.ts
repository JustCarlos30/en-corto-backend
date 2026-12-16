// Cobro CoDi a un paciente y sus estados.
export type PaymentStatus =
  | "draft"
  // La operadora aprobó; el paciente elige monto y forma de pago por WhatsApp.
  | "offered"
  | "sending"
  | "pending"
  | "verified"
  | "expired"
  | "rejected"
  | "unknown"
  | "cancelled";
export type Attendance = "scheduled" | "attended" | "missed" | "cancelled";
export type Patient = {
  phone: string;
  alias: string;
  consent: boolean;
  reminders: boolean;
};
export type Charge = {
  id: string;
  operatorId: string;
  patient: Patient;
  amountMinor: number;
  concept: string;
  appointmentAt: string;
  createdAt: string;
  draftExpiresAt: string;
  status: PaymentStatus;
  attendance: Attendance;
  transactionId?: string;
  codiId?: string;
  /** Cuenta de pey (ULID) a la que se mandó el cobro; el pago debe llegar ahí. */
  bankAccountId?: string;
  approvedAt?: string;
  expiresAt?: string;
  verifiedAt?: string;
  reminderAt?: string;
  reminderState?: "queued" | "sending" | "accepted" | "unknown";
  /** «¡Ya cayó!»: `pending` = no hubo canal (ni outbox ni plantilla). */
  notification?: "queued" | "sending" | "pending" | "accepted" | "unknown";
  evidence?: { sha256: string; cdaSha256: string; checkedAt: string };
  /** Precio total cuando la operadora ofrece anticipo; amountMinor es lo que se cobra. */
  totalMinor?: number;
  /** Anticipo opcional, menor que el total. */
  depositMinor?: number;
  /** Cómo se cobra: notificación al celular (push) o código QR. */
  payMethod?: "push" | "qr";
  /** Celular registrado en CoDi que eligió el paciente, si no es el de su ficha. */
  payPhone?: string;
  /** Conversación del paciente por WhatsApp (flujo de cita). */
  flow?: PatientFlow;
  /** D37: evento de la cita en el calendario conectado de la profesional. */
  calendar?: ChargeCalendarEvent;
};

/**
 * D37: evento de la cita en el calendario conectado. El worker lo reclama
 * (`claimed`) antes de llamar a Google y guarda el id que devuelve, así una
 * cita confirmada tiene un solo evento aunque luego pague y confirme.
 */
export type ChargeCalendarEvent = {
  /** `skipped`: otro cobro de la misma cita ya tiene su evento. */
  state: "claimed" | "created" | "failed" | "skipped";
  /** Hora de la cita para la que es el evento (como está en el cobro). */
  appointmentAt: string;
  /** Último reclamo o resultado (ISO). */
  at: string;
  /** Intentos para esta hora de cita (máximo `CALENDAR_EVENT_ATTEMPTS`). */
  attempts: number;
  /** Id del evento en Google; puede faltar si Google no lo devolvió. */
  eventId?: string;
  /** Cómo quedó el título: «(pagada)» o «(confirmada)». */
  tag?: "pagada" | "confirmada";
};

/** D37: intentos por cita para crear su evento y espera entre intentos. */
export const CALENDAR_EVENT_ATTEMPTS = 3;
export const CALENDAR_EVENT_RETRY_MS = 10 * 60_000;

/** Paso del paciente en la conversación de su cita. */
export type FlowStep =
  | "offer"
  | "amount"
  | "codi"
  | "learn"
  | "method"
  | "phone"
  | "other_phone"
  | "waiting"
  | "paid"
  | "remind"
  | "reschedule"
  | "moving"
  // Lo que escriba el paciente se reenvía a la operadora.
  | "handoff"
  | "closed";

export type PatientFlow = {
  step: FlowStep;
  updatedAt: string;
  /** Horarios libres ofrecidos al reagendar (ISO con zona). */
  slots?: string[];
  /** Respuesta al recordatorio: viene o quiere cambiar. */
  confirmed?: "yes" | "reschedule";
  /** Ya se le mandó el recordatorio del día anterior. */
  reminded?: boolean;
  /**
   * La invitación a apartar no salió (ventana de 24 h cerrada y sin plantilla
   * aprobada): el worker la manda en cuanto se pueda, una sola vez (D24).
   */
  offerPending?: boolean;
  /**
   * Avisos del cobro CoDi en curso (D29): el worker los reclama antes de
   * mandarlos (una sola vez cada uno por solicitud CoDi). Al mandar otro
   * código se reinicia con `retries` + 1.
   */
  codi?: CodiNotices;
  /**
   * La invitación se reenvió (`Recordar` de un cobro `offered`) o salió tarde
   * (pendiente, D24): cuenta para la regla de un solo recordatorio (D30).
   */
  reofferedAt?: string;
  /**
   * Cuándo le llegó al cliente la invitación la última vez (al aprobar, al
   * reenviarla o al salir tarde). El aviso de cita sin confirmar
   * (D30) espera 30 min desde aquí (D35).
   */
  offeredAt?: string;
  /**
   * D36: última vez que se le contestó «En cuanto el banco confirme tu pago
   * te aviso» a un «ya pagué» o a una imagen (una vez cada 10 min).
   */
  paidClaimAt?: string;
  /** Cita sin confirmar (D30): aviso a la profesional y recordatorio único. */
  unconfirmed?: UnconfirmedNotice;
  /**
   * La CLABE del consultorio aún no está activa en pey (BANK_ROUTING=required):
   * al paciente solo se le pide confirmar asistencia; no hay pago.
   */
  attendanceOnly?: boolean;
};

/**
 * Cita sin confirmar (D30). El worker lo reclama una vez por cita
 * (`appointmentAt`): si la cita se mueve, la nueva hora cuenta como otra cita.
 */
export type UnconfirmedNotice = {
  /** Hora de la cita que se avisó (como está guardada en el cobro). */
  appointmentAt: string;
  /** Cuándo se reclamó el aviso (a la profesional, una sola vez). */
  alertedAt: string;
  /** El recordatorio al cliente salió por plantilla o por la ventana de 24 h. */
  remindedAt?: string;
  /** Por dónde salió, o por qué no salió. */
  client:
    | "template"
    | "window"
    | "no_channel"
    | "already_reminded"
    | "no_consent"
    | "offer_pending"
    /** Ya escribió o tocó un botón después de la invitación (D35). */
    | "client_replied";
};

/** Avisos al cliente sobre la solicitud CoDi en curso (D29). */
export type CodiNotices = {
  /** «Tu código vence en unos minutos» (≈3 min antes de vencer). */
  warnedAt?: string;
  /** «Tu código venció sin pagarse. ¿Qué prefieres?». */
  expiredAt?: string;
  /** El único recordatorio, 15 min después del aviso de vencimiento. */
  nudgedAt?: string;
  /** Solicitudes CoDi nuevas que pidió el cliente (máximo 2). */
  retries?: number;
  /** Sin más avisos automáticos («Pagar después», tope o revisión). */
  later?: boolean;
};
