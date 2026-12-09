// Cobro CoDi a un paciente y sus estados.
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
