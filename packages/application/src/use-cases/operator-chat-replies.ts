// Textos fijos de la respuesta a quien escribe al WhatsApp del consultorio.
/**
 * Cuánto espera el worker antes de volver a
 * contestar dónde está la app al mismo número (una vez al día).
 */
export const POINTER_WINDOW_MS = 24 * 3_600_000;

/** Respuesta única a una operadora que escribe al WhatsApp de pacientes. */
export const operatorPointer = (origin?: string) =>
  `Este WhatsApp ahora es solo para tus pacientes: por aquí les llegan sus recordatorios y cobros CoDi. Tus cobros, agenda, planes y avisos están en la app de En Corto${
    origin ? ` y en ${origin}/app/` : ""
  }. Por aquí ya no atiendo mensajes del consultorio.`;

/**
 * Respuesta única a un número sin cuenta ni cita abierta: puede ser un
 * paciente, así que no habla de cuentas ni de ventas.
 */
export const strangerPointer =
  "Hola. Este número solo envía avisos de citas y cobros de consultorios. Si tienes una cita, tu consultorio te escribirá por aquí. Para no recibir mensajes, responde BAJA.";
