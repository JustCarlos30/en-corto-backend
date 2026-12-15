// Pacientes del consultorio (API v1): validación de filas y teléfonos.
import type { Patient } from "@encorto/domain";
import type { PaymentStore } from "../ports/payment-store.js";

export const PANEL_IMPORT_LIMIT = 200;

export type PanelStore = Pick<
  PaymentStore,
  "allPatients" | "savePatient" | "list"
>;

/** Teléfono MX a 10 dígitos; acepta espacios, guiones y lada 52 o 521. */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  const local = digits.replace(/^52(1)?(?=\d{10}$)/, "");
  return /^\d{10}$/.test(local) ? local : null;
}

/**
 * Forma canónica del número de WhatsApp de una operadora: un celular de
 * México llega como `52…` o `521…` (y la app manda 10 dígitos); los tres dan
 * `52` + 10 dígitos, así un mismo teléfono tiene un solo operatorId. Otros
 * países quedan con sus dígitos tal cual. Se usa en cada frontera (código,
 * alta, operators.resolve, entrada de Kapso) con API_V1=on.
 */
export function canonicalWhatsAppPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  const local =
    /^(52|521)\d{10}$/.test(digits) || /^\d{10}$/.test(digits)
      ? normalizePhone(digits)
      : null;
  return local ? `52${local}` : digits;
}

/** Valida una fila del panel; devuelve el paciente o el motivo de rechazo. */
export function panelPatient(raw: unknown): Patient | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return "Fila inválida";
  const r = raw as Record<string, unknown>;
  const alias =
    typeof r.alias === "string" ? r.alias.trim().replace(/\s+/g, " ") : "";
  if (!alias || alias.length > 80) return "Nombre de 1 a 80 caracteres";
  if (/[<>{}|]/.test(alias)) return "El nombre tiene caracteres no permitidos";
  const phone = typeof r.phone === "string" ? normalizePhone(r.phone) : null;
  if (!phone) return "Teléfono de 10 dígitos";
  if (typeof r.consent !== "boolean") return "Indica el consentimiento";
  return { alias, phone, consent: r.consent, reminders: r.consent };
}
