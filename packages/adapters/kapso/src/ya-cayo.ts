import { KAPSO_API } from "./http.js";

// «¡Ya cayó!» por plantilla aprobada (DECISIONS.md, D7): para cuando la
// operadora no tiene sesión de WhatsApp abierta. Variables del cuerpo:
// {{1}} alias del paciente, {{2}} importe («$650.00»). Nada de teléfonos.

const TIMEOUT_MS = 10_000;

export function createKapsoYaCayoSender(options: {
  apiKey: string;
  phoneNumberId: string;
  /** Nombre de la plantilla aprobada (KAPSO_TEMPLATE_YA_CAYO). */
  name: string;
  language: string;
}): (
  phone: string,
  params: { alias: string; amount: string },
) => Promise<"accepted" | "failed" | "unknown"> {
  const { apiKey, phoneNumberId, name, language } = options;
  if (
    !apiKey.trim() ||
    !/^\d+$/.test(phoneNumberId) ||
    !/^[a-z0-9_]{1,512}$/.test(name) ||
    !language.trim()
  )
    throw new Error("Invalid Kapso template configuration");
  return async (phone, params) => {
    if (!/^\+?\d{7,15}$/.test(phone)) return "failed";
    const text = (v: string) => v.replace(/[\n\t]+/g, " ").slice(0, 200);
    try {
      const response = await fetch(`${KAPSO_API}/${phoneNumberId}/messages`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: phone.replace(/^\+/, ""),
          type: "template",
          template: {
            name,
            language: { code: language },
            components: [
              {
                type: "body",
                parameters: [
                  { type: "text", text: text(params.alias) },
                  { type: "text", text: text(params.amount) },
                ],
              },
            ],
          },
        }),
      });
      await response.body?.cancel();
      if (response.ok) return "accepted";
      // 4xx (salvo 408) = WhatsApp la rechazó: no salió. Lo demás es ambiguo.
      return response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408
        ? "failed"
        : "unknown";
    } catch {
      // Sin reintentar un POST ni exponer el error del proveedor.
      return "unknown";
    }
  };
}
