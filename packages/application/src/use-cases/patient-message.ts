// Mensaje de la operadora a un paciente (paso `message` de un plan aprobado).
// Solo texto libre dentro de la ventana de 24 h de WhatsApp, a un paciente del
// consultorio con consentimiento y sin BAJA; nunca como plantilla de marketing.
import type { Patient } from "@encorto/domain";
import { MAX_MESSAGE_CHARS } from "../operations/operation.js";
import type { PatientSender } from "../ports/patient-sender.js";
import type { PatientWindow } from "../ports/patient-window.js";
import type { PaymentStore } from "../ports/payment-store.js";
import { windowRemaining } from "./patient-channel.js";

export type PatientMessageDeps = {
  /** Cobros y pacientes del consultorio de la operadora. */
  store: Pick<PaymentStore, "patients">;
  window: PatientWindow;
  now: () => Date;
};

/**
 * ¿Se le puede escribir a ese paciente ahora? Lo usan proponer (API y
 * asistente) y ejecutar (worker), que vuelve a revisar todo antes de enviar.
 */
export async function messageRecipient(
  d: PatientMessageDeps,
  phone: string,
): Promise<{ patient: Patient } | { reason: string }> {
  const found = await d.store.patients(phone);
  const patient = found.length === 1 ? found[0] : undefined;
  if (!patient || patient.phone !== phone)
    return { reason: "ese teléfono no es de un paciente de tu consultorio" };
  // La BAJA del paciente retira el consentimiento en todos los consultorios.
  if (!patient.consent)
    return {
      reason: `*${patient.alias}* no tiene permiso para recibir mensajes (sin consentimiento o pidió BAJA)`,
    };
  // Mensaje libre sin plantilla: la misma regla que el resto (patient-channel).
  if ((await windowRemaining(d.window, phone, d.now())) <= 0)
    return {
      reason: `la ventana de 24 h de WhatsApp con *${patient.alias}* está cerrada: solo se le puede escribir si te escribió en las últimas 24 horas`,
    };
  return { patient };
}

/**
 * Worker: manda el texto aprobado como mensaje libre (nunca plantilla). Si ya
 * no se puede (BAJA, ventana cerrada, WhatsApp lo rechaza), no se envía y el
 * resultado lo dice con un aviso (el paso queda fallido).
 */
export async function sendPatientMessage(
  d: PatientMessageDeps & { send: PatientSender; simulated: boolean },
  step: { phone: string; alias: string; text: string },
): Promise<string> {
  // El paso guardado se revisa otra vez: 10 dígitos y 1 a 250 caracteres.
  if (
    !/^\d{10}$/.test(step.phone) ||
    step.text.trim().length === 0 ||
    step.text.length > MAX_MESSAGE_CHARS
  )
    return `⚠️ No le escribí a *${step.alias}*: formato inválido o paso no permitido.`;
  const check = await messageRecipient(d, step.phone);
  if ("reason" in check)
    return `⚠️ No le escribí a *${step.alias}*: ${check.reason}.`;
  const sent = `💬 Le escribí a *${check.patient.alias}*: «${step.text}»`;
  if (d.simulated) return `SIMULACIÓN. ${sent}`;
  try {
    await d.send.send(step.phone, { text: step.text });
  } catch {
    return `⚠️ No le escribí a *${check.patient.alias}*: WhatsApp no aceptó el mensaje. No se reintenta.`;
  }
  return sent;
}
