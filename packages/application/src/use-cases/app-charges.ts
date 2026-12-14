// Cobros y agenda para la app y el dashboard (API v1). Solo lectura, salvo
// cancelar un borrador (igual que el comando Cancelar de WhatsApp).
import { createHmac } from "node:crypto";
import type { Charge, PaymentStatus } from "@encorto/domain";
import type { EventOutbox } from "../ports/event-outbox.js";
import type {
  ChargeListOptions,
  PaymentStore,
} from "../ports/payment-store.js";

export const PAYMENT_STATUSES: readonly PaymentStatus[] = [
  "draft",
  "offered",
  "sending",
  "pending",
  "verified",
  "expired",
  "rejected",
  "unknown",
  "cancelled",
];

export const isPaymentStatus = (value: string): value is PaymentStatus =>
  (PAYMENT_STATUSES as readonly string[]).includes(value);

/**
 * Id estable del paciente sin revelar su teléfono: HMAC con un secreto del
 * servidor, por consultorio. Un hash simple del teléfono se revierte con
 * fuerza bruta (son 10 dígitos y el cobro ya muestra los últimos 4).
 */
export const appPatientId = (
  secret: string,
  businessId: string,
  phone: string,
) =>
  createHmac("sha256", secret)
    .update(`patient:${businessId}:${phone}`)
    .digest("hex")
    .slice(0, 16);

export type AppCharge = {
  id: string;
  patient: { id: string; alias: string; phoneLast4: string };
  amountMinor: number;
  totalMinor?: number;
  depositMinor?: number;
  concept: string;
  appointmentAt: string;
  status: PaymentStatus;
  attendance: Charge["attendance"];
  payMethod?: "push" | "qr";
  createdAt: string;
  approvedAt?: string;
  expiresAt?: string;
  verifiedAt?: string;
};

/**
 * Cobro en el formato del contrato (`Charge`). Nunca el teléfono completo, el
 * celular de CoDi, ids de pey ni evidencia; `verifiedAt` solo con pago
 * confirmado por pey (status `verified`).
 */
export function toAppCharge(c: Charge, patientId: (phone: string) => string) {
  const charge: AppCharge = {
    id: c.id,
    patient: {
      id: patientId(c.patient.phone),
      alias: c.patient.alias,
      phoneLast4: c.patient.phone.slice(-4),
    },
    amountMinor: c.amountMinor,
    ...(c.totalMinor !== undefined ? { totalMinor: c.totalMinor } : {}),
    ...(c.depositMinor !== undefined ? { depositMinor: c.depositMinor } : {}),
    concept: c.concept,
    appointmentAt: c.appointmentAt,
    status: c.status,
    attendance: c.attendance,
    ...(c.payMethod ? { payMethod: c.payMethod } : {}),
    createdAt: c.createdAt,
    ...(c.approvedAt ? { approvedAt: c.approvedAt } : {}),
    ...(c.expiresAt ? { expiresAt: c.expiresAt } : {}),
    ...(c.status === "verified" && c.verifiedAt
      ? { verifiedAt: c.verifiedAt }
      : {}),
  };
  return charge;
}

/** AAAA-MM-DD válido (fecha de calendario real). */
export function validDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const at = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day);
}

export const encodeChargeCursor = (c: Charge) =>
  Buffer.from(JSON.stringify([c.appointmentAt, c.id])).toString("base64url");

export function decodeChargeCursor(
  cursor: string,
): ChargeListOptions["after"] | null {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      value[0].length <= 64 &&
      typeof value[1] === "string" &&
      value[1].length > 0 &&
      value[1].length <= 128
    )
      return { appointmentAt: value[0], id: value[1] };
  } catch {}
  return null;
}

/** Página de cobros, cita más reciente primero. */
export async function listAppCharges(d: {
  store: Pick<PaymentStore, "list">;
  patientId: (phone: string) => string;
  from?: string;
  to?: string;
  status?: PaymentStatus;
  after?: ChargeListOptions["after"];
  limit: number;
}): Promise<{ items: AppCharge[]; nextCursor: string | null }> {
  const rows = await d.store.list({
    ...(d.from ? { from: d.from } : {}),
    ...(d.to ? { to: d.to } : {}),
    ...(d.status ? { status: d.status } : {}),
    ...(d.after ? { after: d.after } : {}),
    limit: d.limit + 1,
  });
  const page = rows.slice(0, d.limit);
  const last = page.at(-1);
  return {
    items: page.map((c) => toAppCharge(c, d.patientId)),
    nextCursor: rows.length > d.limit && last ? encodeChargeCursor(last) : null,
  };
}

/** Citas y cobros de un día, en orden de hora (igual que la agenda del panel). */
export async function appAgenda(d: {
  store: Pick<PaymentStore, "list">;
  patientId: (phone: string) => string;
  day: string;
}): Promise<AppCharge[] | null> {
  if (!validDay(d.day)) return null;
  const charges = await d.store.list({ day: d.day });
  return charges
    .sort((a, b) => a.appointmentAt.localeCompare(b.appointmentAt))
    .map((c) => toAppCharge(c, d.patientId));
}

export type CancelResult =
  | { kind: "cancelled"; charge: Charge }
  | { kind: "not_found" }
  | { kind: "conflict"; message: string };

/**
 * Cancela un borrador, igual que el comando `Cancelar` (lo escribe la
 * operadora: no requiere plan). Un cobro ya enviado no se revoca aquí. Publica
 * `charge.updated`.
 */
export async function cancelAppCharge(d: {
  store: Pick<PaymentStore, "get" | "cancel">;
  events?: EventOutbox;
  businessId: string;
  operatorId: string;
  id: string;
  now: Date;
}): Promise<CancelResult> {
  const charge = await d.store.get(d.id);
  if (!charge) return { kind: "not_found" };
  if (charge.status !== "draft")
    return {
      kind: "conflict",
      message:
        charge.status === "cancelled"
          ? "Ese cobro ya estaba cancelado."
          : "Ese cobro ya se envió, se pagó o venció; no se puede cancelar.",
    };
  if (!(await d.store.cancel(d.id, d.operatorId)))
    return {
      kind: "conflict",
      message:
        charge.operatorId === d.operatorId
          ? "El cobro cambió; vuelve a cargar."
          : "Solo quien preparó el cobro puede cancelarlo.",
    };
  const after = (await d.store.get(d.id)) ?? {
    ...charge,
    status: "cancelled" as const,
    attendance: "cancelled" as const,
  };
  await d.events?.publish(
    {
      // Los cobros son del consultorio: lo ven todas sus operadoras.
      businessId: d.businessId,
      type: "charge.updated",
      data: { chargeId: d.id, status: after.status },
    },
    d.now,
  );
  return { kind: "cancelled", charge: after };
}
