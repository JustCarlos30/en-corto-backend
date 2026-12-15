// Textos fijos del chat de operadora.
import type { TemplateName } from "@encorto/domain";
import type { ChatTemplateResult } from "../ports/operator-chat-store.js";

export const promptLogin =
  "Para continuar, escribe «Entrar» en este chat. Después de autenticarte, repite tu solicitud.";
export const help = [
  "Escríbeme normal, como a tu asistente:",
  "• ¿Qué tengo hoy?",
  "• Agrega a Ana López, 55 1234 5678, ya aceptó cobros",
  "• Cóbrale 550 a Ana por su consulta de mañana a las 10",
  "• ¿Ana ya pagó?",
  "",
  "Te muestro el plan y respondes *Sí* o *No*. Nada se envía sin tu Sí.",
  "",
  "_Otros: Uso · Salir_",
].join("\n");

/**
 * OPERATOR_WHATSAPP=pointer: cuánto espera el worker antes de volver a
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

/** La web ya no usa enlaces mágicos: se entra con Google (ADR 0020). */
export const webHelp = (panel: string) =>
  `\n\nPara la web: *Entrar con Google* en ${panel}. La primera vez escribe *Vincular Google*.`;

export function describeTemplate(
  result: ChatTemplateResult,
  template: TemplateName,
): string {
  const name = template === "confirmacion" ? "confirmación" : "recordatorio";
  switch (result.status) {
    case "previewed":
      return `Vista previa de ${name}: ${result.preview}`;
    case "accepted":
      return `Kapso aceptó la plantilla de ${name} para el chat de prueba. Aún no hay constancia de entrega.`;
    case "failed":
      return `Kapso rechazó la plantilla de ${name}. Revisa su configuración antes de volver a pedirla.`;
    case "unknown":
      return "No pude confirmar el envío. Revisa el chat antes de repetirlo.";
    case "unavailable":
      return "Todavía no hay un chat de prueba y plantillas configurados para enviar.";
    case "denied":
      return promptLogin;
  }
}
