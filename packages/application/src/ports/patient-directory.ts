// Pacientes y pagos para la API v1 (app y dashboard). Solo lectura: las altas
// siguen pasando por `PaymentStore.savePatient` con las reglas del panel.
import type { Charge, Patient } from "@encorto/domain";

/**
 * Paciente con id opaco (ObjectId en hex, 24 caracteres). El id nunca deriva
 * del teléfono: es lo único que viaja en URLs, cursores y logs.
 */
export type DirectoryPatient = Patient & { id: string };

export type PatientPage = {
  items: DirectoryPatient[];
  /** id del último de la página si hay más; null si no. */
  next: string | null;
};

export interface PatientDirectory {
  /**
   * Pacientes por nombre (y luego id), del consultorio. `q`: nombre (cada
   * palabra al inicio de una palabra) o dígitos del teléfono. `after`: id del
   * último paciente de la página anterior. null si `after` no existe aquí.
   */
  page(options: {
    q?: string;
    after?: string;
    limit: number;
  }): Promise<PatientPage | null>;
  byId(id: string): Promise<DirectoryPatient | null>;
  /**
   * `publicId` de cada teléfono (10 dígitos) que exista en el consultorio,
   * para el `patient.id` de los cobros. Los que no existen no aparecen.
   */
  idsByPhone(phones: readonly string[]): Promise<Map<string, string>>;
  /** Cobros de ese teléfono (cita más reciente primero) y conteos totales. */
  history(
    phone: string,
    limit: number,
  ): Promise<{ charges: Charge[]; verifiedPayments: number; missed: number }>;
}

/** Pago confirmado por pey y conciliado («¡Ya cayó!»). */
export type VerifiedPayment = {
  chargeId: string;
  alias: string;
  amountMinor: number;
  concept: string;
  verifiedAt: string;
  /** Huellas del CEP validado contra Banxico, si la operadora lo adjuntó. */
  evidence?: { sha256: string; checkedAt: string };
};

export interface PaymentHistory {
  /**
   * Cobros `verified` con `verifiedAt` en [from, to), más reciente primero
   * (desempate por id). `before`: último de la página anterior. Devuelve
   * hasta `limit` elementos.
   */
  verified(options: {
    from?: string;
    to?: string;
    before?: { verifiedAt: string; chargeId: string };
    limit: number;
  }): Promise<VerifiedPayment[]>;
}
