// Mensajes al paciente por WhatsApp durante el flujo de su cita.

/** Botón de respuesta rápida: id fijo (prefijo `pac_`) y título de hasta 20 caracteres. */
export type PatientButton = { id: string; title: string };
/** Texto con hasta 3 botones. */
export type PatientMessage = { text: string; buttons?: PatientButton[] };

/**
 * Lo que mandó el paciente: un botón conocido, texto libre o un archivo
 * (imagen, documento o audio; D36). Del archivo no se guarda nada: ni el id
 * de WhatsApp, ni el contenido, ni el pie de foto.
 */
export type PatientInput =
  | { kind: "button"; id: string }
  | { kind: "text"; text: string }
  | { kind: "media" };

/** Mensaje entrante de un paciente con una cita abierta, ya autenticado por la API. */
export type PatientInboxMessage = {
  id: string;
  businessId: string;
  /** 10 dígitos, sin lada de país. */
  phone: string;
  input: PatientInput;
  receivedAt: string;
  /**
   * Id de WhatsApp del mensaje entrante (`wamid…`), solo para marcarlo como
   * leído (D28). Ausente en mensajes guardados antes de D28.
   */
  waMessageId?: string;
};

/** Mensaje que solo abrió la ventana y falta marcar como leído (D28). */
export type PatientReadReceipt = {
  businessId: string;
  /** 10 dígitos, sin lada de país. */
  phone: string;
  waMessageId: string;
};

/**
 * Plantillas de WhatsApp que puede usar el flujo de cita (D25):
 * - `apartar`: invitación con fecha completa y monto (4 variables);
 * - `apartarHoy`: confirmación de una cita de HOY (nombre, negocio, hora);
 * - `recordatorio`: recordatorio del día anterior, «mañana a las» (hora);
 * - `recordatorioHoy`: cita de hoy que sigue sin confirmar (hora).
 */
export type PatientTemplate =
  | "apartar"
  | "apartarHoy"
  | "recordatorio"
  | "recordatorioHoy";

export interface PatientSender {
  /** Mensaje libre: solo llega si el paciente escribió en las últimas 24 h. */
  send(phone: string, message: PatientMessage): Promise<void>;
  /** QR CoDi como imagen PNG en base64. */
  sendImage(phone: string, pngBase64: string, caption: string): Promise<void>;
  /**
   * Palomitas azules (y «escribiendo…» con `typing`) para un mensaje que
   * recibió nuestro número (D28). Mejor esfuerzo: nunca lanza.
   */
  markRead?(waMessageId: string, typing: boolean): Promise<void>;
  /** ¿Esa plantilla está configurada (aprobada y con nombre en Kapso)? */
  hasTemplate(name: PatientTemplate): boolean;
  /**
   * Plantilla aprobada por Meta con variables y botones de respuesta rápida
   * (sus ids viajan como payload). false si esa plantilla no está configurada.
   */
  sendTemplate(
    phone: string,
    name: PatientTemplate,
    params: string[],
    buttons: string[],
  ): Promise<boolean>;
}

export interface PatientInbox {
  enqueue(
    message: Omit<PatientInboxMessage, "receivedAt">,
    now: Date,
  ): Promise<"queued" | "duplicate">;
  /**
   * Solo la hora del mensaje entrante de un paciente del consultorio sin una
   * cita abierta: abre la ventana de 24 h. Se guarda ya atendido y sin texto
   * (el worker no lo reclama ni le contesta).
   */
  recordInbound(
    message: Pick<PatientInboxMessage, "id" | "businessId" | "phone"> &
      Pick<Partial<PatientInboxMessage>, "waMessageId">,
    now: Date,
  ): Promise<"recorded" | "duplicate">;
  claim(now: Date): Promise<PatientInboxMessage | null>;
  /**
   * Toma (una sola vez) un mensaje reciente que solo abrió la ventana y aún
   * no se marca como leído (D28). Opcional.
   */
  claimReadReceipt?(now: Date): Promise<PatientReadReceipt | null>;
  finish(id: string, now: Date): Promise<void>;
}
