import type { Env } from "./env.js";

// WhatsApp de la operadora. Desde que la app y el dashboard (API v1) son su
// lugar de trabajo, el WhatsApp del consultorio es solo para pacientes.
//
// - `full` (por omisión): como siempre. La operadora puede escribirle al bot
//   (comandos, asistente, «Entrar») y recibe avisos de texto libre.
// - `pointer`: lo que la operadora mande por WhatsApp no lo atiende nadie; el
//   worker contesta una vez (con tope) dónde está la app. «Entrar» no abre
//   sesión y no salen avisos de texto libre: llegan por la app (SSE y push).
//   Siguen el código de acceso (KAPSO_TEMPLATE_OTP) y «¡Ya cayó!» por
//   plantilla (KAPSO_TEMPLATE_YA_CAYO), que no dependen de la ventana de 24 h.
// La leen el api y el worker; deben tener el mismo valor.

export type OperatorWhatsApp = "full" | "pointer";

/**
 * OPERATOR_WHATSAPP: `full` (omisión) o `pointer`.
 * @deprecated El modo `full` (operadora por WhatsApp) se retira cuando
 * producción corra `pointer` con `API_V1=on`; entonces sobra la bandera.
 * Ver docs/deuda.md.
 */
export function readOperatorWhatsApp(env: Env): OperatorWhatsApp {
  const value = env.OPERATOR_WHATSAPP?.trim() || "full";
  if (value !== "full" && value !== "pointer")
    throw new Error("Revisa OPERATOR_WHATSAPP");
  return value;
}
