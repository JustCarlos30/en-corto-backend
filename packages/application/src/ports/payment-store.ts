import type {
  Attendance,
  Charge,
  DayTally,
  FlowStep,
  Patient,
  PatientFlow,
  PaymentEvent,
  PaymentStatus,
  UnconfirmedNotice,
} from "@encorto/domain";
import type { CreationResult } from "./payment-gateway.js";

/** Cambios que el flujo del paciente aplica junto con su paso. */
export type FlowChange = Pick<PatientFlow, "step"> &
  Partial<Pick<PatientFlow, "slots" | "confirmed">> &
  Partial<Pick<Charge, "amountMinor" | "payMethod" | "payPhone">>;

export type ChargeListOptions = {
  day?: string;
  phone?: string;
  from?: string;
  to?: string;
  status?: PaymentStatus;
  after?: { appointmentAt: string; id: string };
  limit?: number;
};

export interface PaymentStore {
  savePatient(patient: Patient, operatorId: string, now: Date): Promise<void>;
  patients(query: string): Promise<Patient[]>;
  /** Todos los pacientes del negocio por nombre, hasta `limit`. */
  allPatients(limit: number): Promise<Patient[]>;
  optOut(phone: string, now: Date): Promise<void>;
  draft(charge: Charge): Promise<void>;
  get(id: string): Promise<Charge | null>;
  /**
   * Cobros por fecha de la cita, más reciente primero (hasta 100 sin `limit`).
   * `day`, `from` y `to` son AAAA-MM-DD de la hora local de la cita; `after`
   * continúa una página después de ese cobro (mismo orden).
   */
  list(options: ChargeListOptions): Promise<Charge[]>;
  approve(id: string, operatorId: string, now: Date): Promise<Charge | null>;
  /**
   * Cancela un cobro aún sin pagar de esa operadora (`CANCELLABLE_STATUSES`):
   * cierra el flujo del cliente y quita la invitación pendiente (D24). false
   * si ya no se puede (pagado, enviándose, cancelado o de otra operadora).
   */
  cancel(id: string, operatorId: string): Promise<boolean>;
  creationResult(
    id: string,
    result:
      | CreationResult
      | { status: "accepted"; qrId: string; bankAccountId?: string },
    now: Date,
  ): Promise<void>;
  /** Borrador → offered: el paciente elige monto y forma de pago (flujo de cita). */
  offer(
    id: string,
    operatorId: string,
    now: Date,
    /** Sin CLABE activa: la invitación solo pide confirmar asistencia. */
    options?: { attendanceOnly?: boolean },
  ): Promise<Charge | null>;
  /**
   * Invitación a apartar que no salió (`pending: true`) o que ya salió o se
   * descarta (`false`). Marcar exige `offered` en el paso `offer`; desmarcar
   * devuelve true solo si estaba marcada (así se manda una sola vez).
   */
  markOfferPending(id: string, pending: boolean, now: Date): Promise<boolean>;
  /**
   * Invitaciones pendientes (`flow.offerPending`) de cobros `offered` en el
   * paso `offer`, cita más próxima primero (hasta 50).
   */
  pendingOffers(now: Date): Promise<Charge[]>;
  /**
   * D29: cobros CoDi del flujo (`waiting`, `pending`/`expired`) con algún
   * aviso por mandar (por vencer, vencido o su único recordatorio), hasta 50.
   * Opcional: sin él no hay avisos.
   */
  codiNotices?(now: Date): Promise<Charge[]>;
  /**
   * D29: reclama un aviso de la solicitud CoDi en curso (misma `expiresAt`)
   * antes de mandarlo: true solo la primera vez y si sigue sin pagar, en
   * `waiting` y sin «Pagar después».
   */
  claimCodiNotice?(
    id: string,
    kind: "warnedAt" | "expiredAt" | "nudgedAt",
    expiresAt: string,
    now: Date,
  ): Promise<boolean>;
  /** D29: sin más avisos automáticos de ese cobro. */
  stopCodiNotices?(id: string, now: Date): Promise<boolean>;
  /**
   * D29: otra solicitud CoDi en el MISMO cobro (vencida y ya avisada, sin
   * pagar): `pending`/`expired` → `sending` con 10 min nuevos y
   * `flow.codi.retries` + 1 (máximo 2). null si ya no aplica (reclamo único).
   */
  restartCodi?(
    id: string,
    expiresAt: string,
    now: Date,
  ): Promise<Charge | null>;
  /**
   * D33: pey rechazó el push (p. ej. el celular no tiene CoDi), así que no
   * hay solicitud en pey. El MISMO cobro vuelve a `offered` en el paso
   * `method` para que el cliente elija QR u otro celular, con
   * `flow.codi.retries` + 1 (mismo tope de 2 que «Mandar otro código»). Solo
   * un push `rejected` en `waiting` sin `transactionId` ni `codiId`. null si
   * ya no aplica (reclamo único).
   */
  reopenRejectedCodi?(id: string, now: Date): Promise<Charge | null>;
  /**
   * D30: cobros `offered` en el paso `offer`, sin cancelar, con la cita en
   * las próximas 24 h (más próxima primero, hasta 50). Opcional: sin él no
   * hay avisos de cita sin confirmar.
   */
  unconfirmedDue?(now: Date): Promise<Charge[]>;
  /**
   * D30: reclama el aviso de cita sin confirmar antes de mandar nada: true
   * solo la primera vez para esa hora de cita (`notice.appointmentAt`) y si
   * el cobro sigue `offered` en el paso `offer` sin cancelar. Guarda
   * `flow.unconfirmed` en la misma escritura.
   */
  claimUnconfirmed?(
    id: string,
    notice: UnconfirmedNotice,
    now: Date,
  ): Promise<boolean>;
  /**
   * D30: la invitación de un cobro `offered` se reenvió o salió tarde
   * (`flow.reofferedAt`): cuenta para la regla de un solo recordatorio.
   */
  markReoffered?(id: string, now: Date): Promise<boolean>;
  /**
   * D35: la invitación de un cobro `offered` en el paso `offer` le llegó al
   * cliente (`flow.offeredAt` = ahora): al aprobar, al reenviarla o al salir
   * tarde. El aviso de cita sin confirmar espera 30 min desde ahí.
   */
  markOffered?(id: string, now: Date): Promise<boolean>;
  /** Cita abierta más reciente de ese teléfono (10 dígitos). */
  activeFlow(phone: string): Promise<Charge | null>;
  /** Avanza el flujo solo si sigue en `from` (sin carreras entre mensajes). */
  advanceFlow(
    id: string,
    from: FlowStep,
    change: FlowChange,
    now: Date,
  ): Promise<boolean>;
  /** offered → sending con el monto y medio que eligió el paciente. */
  startPayment(id: string, now: Date): Promise<Charge | null>;
  /** Nueva fecha aprobada por la operadora; cierra el flujo. */
  reschedule(id: string, at: string, now: Date): Promise<Charge | null>;
  /**
   * La operadora mueve su cita por su cuenta (DECISIONS.md, D17): solo de esa
   * operadora, con asistencia `scheduled` y estado en
   * `OPERATOR_MOVE_STATUSES`. Cambia la fecha y deja el flujo en el paso que
   * corresponde al pago (`stepAfterOperatorMove`), con el recordatorio del día
   * anterior por mandar. Nunca toca el cobro. null si ya no se cumple.
   */
  moveByOperator(
    id: string,
    operatorId: string,
    at: string,
    now: Date,
  ): Promise<Charge | null>;
  /**
   * Citas esperando que se apruebe su cambio de horario (`moving`), las más
   * viejas primero (hasta 20). Para soltar las que vencieron.
   */
  movingFlows(now: Date): Promise<Charge[]>;
  /** Cobros del flujo de cita ya pagados cuyo comprobante falta mandar. */
  receipts(now: Date): Promise<Charge[]>;
  /** Citas pagadas de las próximas 24 h sin recordatorio de asistencia. */
  confirmations(now: Date): Promise<Charge[]>;
  /** Reclama el recordatorio de asistencia una sola vez. */
  claimConfirmation(id: string, now: Date): Promise<boolean>;
  /**
   * D36: pagó dentro de las 24 h antes de la cita, así que pagar fue su
   * confirmación: `flow.reminded` y `flow.confirmed: "yes"` sin cambiar el
   * paso ni escribirle. Solo un cobro `verified` aún sin recordatorio.
   * Opcional: sin él, el recordatorio de asistencia solo no sale.
   */
  confirmByPayment?(id: string, now: Date): Promise<boolean>;
  /**
   * D36: reclama la respuesta a un «ya pagué» o a una imagen del cliente:
   * true si no se le contestó en los últimos 10 min (`flow.paidClaimAt`).
   * Nunca toca el estado del cobro. Opcional: sin él no se contesta.
   */
  claimPaidAck?(id: string, now: Date): Promise<boolean>;
  /**
   * D37: citas confirmadas (pagadas, o `offered` con «Sí, confirmo» en modo
   * solo asistencia) sin evento en el calendario, o con un intento fallido
   * que ya puede reintentarse; cita desde hace 24 h en adelante, más próxima
   * primero (hasta 10). Opcional: sin él no se crean eventos.
   */
  calendarDue?(now: Date): Promise<Charge[]>;
  /**
   * D37: reclama el evento de la cita antes de llamar al calendario: true
   * solo si el cobro sigue en `appointmentAt`, sin cancelar y sin evento
   * para esa hora (o con un intento fallido reintentable). Sin `moved`,
   * además exige que la cita siga confirmada. Con `moved` (la cita cambió de
   * hora), también reclama si el evento guardado es de otra hora.
   */
  claimCalendarEvent?(
    id: string,
    appointmentAt: string,
    now: Date,
    options?: { moved?: boolean },
  ): Promise<boolean>;
  /** D37: cierra un evento reclamado (`calendar.state: "claimed"`). */
  finishCalendarEvent?(
    id: string,
    result:
      | { state: "created"; eventId?: string; tag?: "pagada" | "confirmada" }
      | { state: "failed" }
      | { state: "skipped" },
    now: Date,
  ): Promise<boolean>;
  receive(event: PaymentEvent, now: Date): Promise<"queued" | "duplicate">;
  nextEvent(now: Date): Promise<PaymentEvent | null>;
  findEventCharge(event: PaymentEvent): Promise<Charge | null>;
  eventResult(
    id: string,
    status: "done" | "review" | "retry",
    now: Date,
  ): Promise<void>;
  settle(charge: Charge, event: PaymentEvent, now: Date): Promise<boolean>;
  expiring(now: Date): Promise<Charge[]>;
  expire(id: string, now: Date): Promise<void>;
  /**
   * Cobros en `unknown` (pey no contestó claro al crearlos) cuya solicitud ya
   * venció hace más de `UNCERTAIN_GRACE_MS`: pasan a `expired` y se devuelven.
   * Un CoDi vencido ya no se puede pagar; si el pago sí entró, el webhook lo
   * concilia igual (settle acepta `expired`).
   */
  expireUncertain?(now: Date): Promise<Charge[]>;
  /**
   * Reclama un «¡Ya cayó!» recién verificado (`queued` → `sending`), tenga o
   * no la operadora sesión de WhatsApp: el evento y el push salen siempre.
   */
  notification(now: Date): Promise<Charge | null>;
  /**
   * Reclama un «¡Ya cayó!» que quedó `pending` (`pending` → `sending`), sin
   * pedir sesión de la operadora; el worker lo cierra (su evento ya salió).
   */
  pendingNotification(now: Date): Promise<Charge | null>;
  /**
   * Cierra el aviso reclamado: `pending` lo deja sin canal; `queued` lo
   * devuelve para reintentar (el evento no salió).
   */
  finishNotification(
    id: string,
    status: "accepted" | "unknown" | "pending" | "queued",
  ): Promise<void>;
  /**
   * D34: cobros del consultorio con cita HOY en la hora del centro de México
   * (`now`): cuántos ya confirmó el banco (`verified`) y cuántos hay en total
   * sin contar cancelados, vencidos ni borradores (`dayTallyCounts`). Para
   * «Van X de N» del «¡Ya cayó!» por plantilla. Opcional.
   */
  dayTally?(now: Date): Promise<DayTally>;
  scheduleReminder(id: string, at: string): Promise<boolean>;
  reminders(now: Date): Promise<Charge[]>;
  claimReminder(id: string, now: Date): Promise<boolean>;
  finishReminder(id: string, status: "accepted" | "unknown"): Promise<void>;
  attendance(id: string, value: Attendance): Promise<boolean>;
  recheck(id: string, now: Date): Promise<void>;
  /**
   * Adjunta la evidencia CEP a un cobro verificado, una sola vez por contenido
   * firmado (`evidenceKey` único). Ya no hay entrada en producción (el CEP por
   * WhatsApp se retiró); la sigue usando el E2E del repo padre
   * (`testing/e2e/support/payment-store.mjs`) y la usará el endpoint de CEP
   * que falta (docs/deuda.md).
   */
  attachEvidence(
    id: string,
    evidence: NonNullable<Charge["evidence"]>,
  ): Promise<"attached" | "duplicate" | "unavailable">;
}
