import type {
  Charge,
  Patient,
  PaymentEvent,
  TestMode,
} from "@encorto/application";
import { MongoServerError } from "mongodb";

// Documentos persistidos de pagos y utilidades compartidas por las operaciones.
export type Scope = { businessId: string; mode: TestMode };
export type ChargeDoc = Charge &
  Scope & {
    _id: string;
    transactionKey?: string;
    nextCheck?: Date;
    evidenceKey?: string;
  };
export type EventDoc = PaymentEvent &
  Scope & {
    _id: string;
    status: string;
    dueAt: Date;
    attempts: number;
    receivedAt: Date;
  };
export type PatientDoc = Patient &
  Scope & {
    _id: string;
    operatorId: string;
    updatedAt: Date;
    aliasKey: string;
    /** Id opaco (ObjectId en hex) para la API v1; nunca deriva del teléfono. */
    publicId?: string;
  };

export const options = {
  writeConcern: { w: "majority" as const },
  timeoutMS: 2000,
};
export const normalize = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
export const duplicate = (error: unknown) =>
  error instanceof MongoServerError && error.code === 11000;
