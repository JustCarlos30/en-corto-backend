import { KAPSO_API } from "./http.js";

// «¡Ya cayó!» por plantilla aprobada (DECISIONS.md, D7 y D34): aviso a la
// profesional además del push. Plantilla `pago_confirmado` (es_MX, UTILITY,
// sin botones): «¡Ya cayó! El banco ya confirmó el pago de {{1}} por {{2}} de
// su consulta de hoy. Con este van {{3}} de {{4}} pagos confirmados en tu
// agenda del día.» Variables: {{1}} alias del paciente, {{2}} importe
// («$550»), {{3}} cobros confirmados de hoy (con este) y {{4}} cobros de hoy
// sin cancelar ni vencer. Meta rechaza la plantilla si faltan variables.
// Nada de teléfonos.

const TIMEOUT_MS = 10_000;

/** Variables del cuerpo de la plantilla, en orden. */
export type YaCayoParams = {
  alias: string;
  amount: string;
  /** Cobros de hoy ya confirmados por el banco, con este (≥ 1). */
  confirmed: number;
  /** Cobros de hoy sin cancelar ni vencer (≥ confirmed). */
  total: number;
};

/** Conteo como texto para Meta: entero ≥ 0 (un valor raro nunca va vacío). */
const count = (n: number) =>
  String(Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);

export function createKapsoYaCayoSender(options: {
  apiKey: string;
  phoneNumberId: string;
  /** Nombre de la plantilla aprobada (KAPSO_TEMPLATE_YA_CAYO). */
  name: string;
  language: string;
}): (
  phone: string,
  params: YaCayoParams,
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
                  { type: "text", text: count(params.confirmed) },
                  { type: "text", text: count(params.total) },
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
