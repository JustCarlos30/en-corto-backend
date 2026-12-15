// Por dónde se le puede escribir a un paciente por WhatsApp ahora mismo. Una
// sola regla para todo lo que sale hacia un paciente (invitación a apartar,
// recordatorios, comprobante, avisos de cambio de cita y mensajes libres):
//   1. plantilla aprobada, si esa clase de mensaje tiene una configurada;
//   2. si no, mensaje libre dentro de la ventana de 24 h de WhatsApp (el
//      paciente escribió al número del negocio en las últimas 24 h);
//   3. si tampoco, no se manda y se dice por qué, en palabras de la operadora.
// La ventana desconocida (sin registro o sin poder leerlo) cuenta como
// cerrada: nunca se adivina que está abierta. Consentimiento y BAJA se revisan
// aparte, antes de llegar aquí.
import { WHATSAPP_WINDOW_MS } from "../operations/operation.js";
import type { PatientWindow } from "../ports/patient-window.js";

export type PatientDelivery =
  /** Mensaje libre permitido; `remainingMs` es lo que le queda a la ventana. */
  | { kind: "window"; remainingMs: number }
  /** Plantilla aprobada de esa clase de mensaje. */
  | { kind: "template" }
  /** No se puede escribir: `reason` va tal cual al resultado de la operadora. */
  | { kind: "none"; code: "window_closed_no_template"; reason: string };

/** Motivo cuando la ventana está cerrada y no hay plantilla aprobada. */
export const WINDOW_CLOSED_REASON =
  "no te ha escrito en las últimas 24 horas y la plantilla aún no está aprobada";
/**
 * Motivo cuando la única plantilla de invitación aprobada es la de citas de
 * hoy y la cita es otro día (D25).
 */
export const WINDOW_CLOSED_TODAY_ONLY_REASON =
  "no te ha escrito en las últimas 24 horas y la plantilla aprobada solo sirve para citas de hoy";
/** Motivo cuando esa clase de mensaje no tiene plantilla (solo sale libre). */
export const WINDOW_CLOSED_FREE_ONLY_REASON =
  "no te ha escrito en las últimas 24 horas";
/** Qué puede hacer la operadora para abrir la ventana. */
export const OPEN_WINDOW_HINT =
  "Pídele que te mande un mensaje al WhatsApp del negocio.";

/**
 * Milisegundos que le quedan a la ventana de 24 h con ese teléfono; 0 si está
 * cerrada, si nunca escribió o si no se pudo leer. A las 24 h exactas ya está
 * cerrada.
 */
export async function windowRemaining(
  window: PatientWindow | undefined,
  phone: string,
  now: Date,
): Promise<number> {
  if (!window) return 0;
  const last = await window.lastInbound(phone).catch(() => null);
  if (!last || !Number.isFinite(last.getTime())) return 0;
  const left = last.getTime() + WHATSAPP_WINDOW_MS - now.getTime();
  // Una marca en el futuro (reloj desfasado) no alarga la ventana.
  return left > 0 ? Math.min(left, WHATSAPP_WINDOW_MS) : 0;
}

/**
 * Decide el canal para un mensaje a `phone`. `template`: true si esa clase de
 * mensaje tiene plantilla aprobada configurada, false si podría tenerla pero
 * aún no, y undefined si solo existe como mensaje libre. Sin `window` (los
 * mensajes libres no están activados) la ventana cuenta como cerrada.
 */
export async function patientChannel(
  d: { window?: PatientWindow; now: () => Date },
  phone: string,
  template?: boolean,
): Promise<PatientDelivery> {
  if (template) return { kind: "template" };
  const remainingMs = await windowRemaining(d.window, phone, d.now());
  if (remainingMs > 0) return { kind: "window", remainingMs };
  return {
    kind: "none",
    code: "window_closed_no_template",
    reason:
      template === false
        ? WINDOW_CLOSED_REASON
        : WINDOW_CLOSED_FREE_ONLY_REASON,
  };
}

/** «No le pude escribir a *Alias*: <motivo>. Pídele que te mande…». */
export const unreachableText = (alias: string, reason: string) =>
  `No le pude escribir a *${alias}*: ${reason}. ${OPEN_WINDOW_HINT}`;

/**
 * La invitación a apartar no salió pero queda guardada (D24): el worker se la
 * manda en cuanto el cliente escriba (o haya plantilla aprobada).
 */
export const pendingOfferText = (alias: string, reason: string) =>
  `No le pude escribir a *${alias}*: ${reason}. La invitación queda lista: le llegará en cuanto te escriba por WhatsApp. ${OPEN_WINDOW_HINT}`;

/** Línea de log sin datos personales: solo qué clase de mensaje no salió. */
export const skippedLogLine = (purpose: PatientPurpose) =>
  `Patient message skipped: reason=window_closed_no_template purpose=${purpose}`;

/** Clases de mensaje al paciente (para el log y las pruebas). */
export type PatientPurpose =
  | "offer"
  | "confirmation"
  | "payment_reminder"
  | "receipt"
  | "move"
  | "move_released";
