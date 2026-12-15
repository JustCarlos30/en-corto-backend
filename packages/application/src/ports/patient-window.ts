/**
 * Ventana de atención de WhatsApp con un paciente, del consultorio que
 * pregunta. La señal es el último mensaje entrante del paciente que recibió la
 * API (firmado por Kapso y guardado en `patient_inbox`). Sin registro, la
 * ventana se considera cerrada: nunca se adivina que está abierta.
 */
export interface PatientWindow {
  /** Último mensaje entrante de ese teléfono (10 dígitos); null si no hay. */
  lastInbound(phone: string): Promise<Date | null>;
}
