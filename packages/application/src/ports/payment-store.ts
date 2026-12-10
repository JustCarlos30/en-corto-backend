import type { Attendance, Charge, Patient, PaymentEvent } from "@yacayo/domain";
import type { PaymentGateway } from "./payment-gateway.js";

export interface PaymentStore {
  savePatient(patient: Patient, operatorId: string, now: Date): Promise<void>;
  patients(query: string): Promise<Patient[]>;
  /** Todos los pacientes del negocio por nombre, hasta `limit`. */
  allPatients(limit: number): Promise<Patient[]>;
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
