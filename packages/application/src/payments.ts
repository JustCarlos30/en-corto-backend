export type PaymentStatus =
  | "draft"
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
  approvedAt?: string;
  expiresAt?: string;
  verifiedAt?: string;
  reminderAt?: string;
  reminderState?: "queued" | "sending" | "accepted" | "unknown";
  notification?: "queued" | "sending" | "accepted" | "unknown";
  evidence?: { sha256: string; cdaSha256: string; checkedAt: string };
};
export type PaymentEvent = {
  id: string;
  transactionId: string;
  amountMinor: number;
  apiKeyId: string;
  bankAccountId: string;
  datePaid: number;
  chargeId?: string;
  trackingKey?: string;
  senderBankCode?: string;
};
export type PaymentTransaction = {
  id: string;
  amountMinor: number;
  status: "PENDING" | "PAID";
  currency: string;
  payableType: string;
  paymentMethod: string;
  chargeId?: string;
  datePaid?: number;
  trackingKey?: string;
};
export interface PaymentGateway {
  create(
    charge: Charge,
  ): Promise<
    | { status: "accepted"; transactionId: string; codiId: string }
    | { status: "rejected" | "unknown" }
  >;
  get(transactionId: string): Promise<PaymentTransaction | null>;
}
export interface PaymentStore {
  savePatient(patient: Patient, operatorId: string, now: Date): Promise<void>;
  patients(query: string): Promise<Patient[]>;
  optOut(phone: string, now: Date): Promise<void>;
  draft(charge: Charge): Promise<void>;
  get(id: string): Promise<Charge | null>;
  list(options: { day?: string; phone?: string }): Promise<Charge[]>;
  approve(id: string, operatorId: string, now: Date): Promise<Charge | null>;
  cancel(id: string, operatorId: string): Promise<boolean>;
  creationResult(
    id: string,
    result: Awaited<ReturnType<PaymentGateway["create"]>>,
    now: Date,
  ): Promise<void>;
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
  notification(now: Date): Promise<Charge | null>;
  finishNotification(id: string, status: "accepted" | "unknown"): Promise<void>;
  canNotify(operatorId: string, now: Date): Promise<boolean>;
  scheduleReminder(id: string, at: string): Promise<boolean>;
  reminders(now: Date): Promise<Charge[]>;
  claimReminder(id: string, now: Date): Promise<boolean>;
  finishReminder(id: string, status: "accepted" | "unknown"): Promise<void>;
  attendance(id: string, value: Attendance): Promise<boolean>;
  evidenceEvent(id: string): Promise<PaymentEvent | null>;
  recheck(id: string, now: Date): Promise<void>;
  attachEvidence(
    id: string,
    evidence: NonNullable<Charge["evidence"]>,
  ): Promise<"attached" | "duplicate" | "unavailable">;
}

export function moneyMinor(value: unknown): number | null {
  const text =
    typeof value === "number"
      ? String(value)
      : typeof value === "string"
        ? value.trim()
        : "";
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(text)) return null;
  const [units, decimals = ""] = text.split(".");
  const result = Number(units) * 100 + Number(decimals.padEnd(2, "0"));
  return Number.isSafeInteger(result) && result > 0 && result <= 100_000_000
    ? result
    : null;
}

export function paymentMatches(
  charge: Charge,
  event: PaymentEvent,
  tx: PaymentTransaction,
): boolean {
  return (
    !!charge.approvedAt &&
    ["sending", "pending", "unknown", "expired", "verified"].includes(
      charge.status,
    ) &&
    (!charge.transactionId || charge.transactionId === event.transactionId) &&
    event.transactionId === tx.id &&
    tx.status === "PAID" &&
    tx.currency === "MXN" &&
    tx.paymentMethod === "CODI" &&
    tx.payableType === "API_CODI_PN" &&
    charge.amountMinor === event.amountMinor &&
    charge.amountMinor === tx.amountMinor &&
    (!tx.chargeId || tx.chargeId === charge.id) &&
    (!event.chargeId || event.chargeId === charge.id) &&
    // Si se perdió la respuesta de creación, solo recuperar con correlación
    // firmada y confirmada activamente por el proveedor.
    (!!charge.transactionId ||
      (event.chargeId === charge.id && tx.chargeId === charge.id))
  );
}

export async function reconcilePayment(
  store: PaymentStore,
  gateway: PaymentGateway,
  now: Date,
): Promise<boolean> {
  const event = await store.nextEvent(now);
  if (!event) return false;
  try {
    const charge = await store.findEventCharge(event);
    if (!charge) {
      await store.eventResult(event.id, "retry", now);
      return true;
    }
    const tx = await gateway.get(event.transactionId);
    if (!tx || tx.status === "PENDING") {
      await store.eventResult(event.id, "retry", now);
      return true;
    }
    if (!paymentMatches(charge, event, tx)) {
      await store.eventResult(event.id, "review", now);
      return true;
    }
    await store.settle(charge, event, now);
    await store.eventResult(event.id, "done", now);
  } catch {
    await store.eventResult(event.id, "retry", now);
  }
  return true;
}

export async function runPaymentMaintenance(d: {
  store: PaymentStore;
  gateway: PaymentGateway;
  now: () => Date;
  hasOperator: (id: string) => boolean;
  notify: (operatorId: string, id: string, text: string) => Promise<void>;
  remind: (phone: string) => Promise<boolean>;
  simulated: boolean;
}): Promise<void> {
  await reconcilePayment(d.store, d.gateway, d.now());
  for (const charge of await d.store.expiring(d.now())) {
    const tx = await d.gateway.get(charge.transactionId ?? "");
    // PAID sin webhook firmado no acredita dinero. Expirado tampoco impide
    // conciliar un pago tardío cuando finalmente llega evidencia completa.
    if (tx && tx.id === charge.transactionId && tx.status === "PENDING")
      await d.store.expire(charge.id, d.now());
  }
  const notice = await d.store.notification(d.now());
  if (notice) {
    let status: "accepted" | "unknown" = "unknown";
    try {
      if (
        d.hasOperator(notice.operatorId) &&
        (await d.store.canNotify(notice.operatorId, d.now()))
      ) {
        await d.notify(
          notice.operatorId,
          notice.id,
          `${d.simulated ? "SIMULACIÓN: " : ""}¡Ya cayó! Cobro ${notice.id}, $${(notice.amountMinor / 100).toFixed(2)} MXN verificado. Consulta Agenda para ver el total.`,
        );
        status = "accepted";
      }
    } finally {
      await d.store.finishNotification(notice.id, status);
    }
  }
  for (const candidate of await d.store.reminders(d.now())) {
    if (!(await d.store.claimReminder(candidate.id, d.now()))) continue;
    let status: "accepted" | "unknown" = "unknown";
    try {
      const current = await d.store.get(candidate.id);
      const patient = (await d.store.patients(candidate.patient.phone))[0];
      if (
        current?.status === "pending" &&
        patient?.consent &&
        patient.reminders &&
        current.attendance !== "cancelled" &&
        (await d.remind(candidate.patient.phone))
      )
        status = "accepted";
    } finally {
      await d.store.finishReminder(candidate.id, status);
    }
  }
}
