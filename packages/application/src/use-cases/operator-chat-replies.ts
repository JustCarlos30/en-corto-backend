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
