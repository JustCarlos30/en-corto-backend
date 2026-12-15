import { KAPSO_API } from "./http.js";

// Texto libre al WhatsApp de quien escribe (la respuesta «la app está en…»).
// Los IDs de botones siguen aquí porque el decodificador los reconoce.

/** IDs fijos de los botones del plan; el decodificador solo acepta estos. */
export const PLAN_BUTTONS = { plan_si: "Sí", plan_no: "No" } as const;

/**
 * Botones de la confirmación de «Vincular Google» (ADR 0020). Equivalen a
 * escribir «Sí vincular» o «No vincular»; nunca a un «Sí» del plan.
 */
export const GOOGLE_BUTTONS = {
  google_si: "Sí vincular",
  google_no: "No vincular",
} as const;

/**
 * Botón atado a una confirmación concreta: `google_si:<id>` / `google_no:<id>`.
 * Tocar el botón de una confirmación ya reemplazada no activa la nueva.
 */
export const GOOGLE_PROMPT_BUTTON =
  /^google_(si|no):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export async function sendKapsoText(
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  text: string,
): Promise<void> {
  await postKapso(apiKey, phoneNumberId, phone, {
    type: "text",
    text: { body: text, preview_url: false },
  });
}

export async function postKapso(
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  message: Record<string, unknown>,
): Promise<void> {
  if (
    !apiKey.trim() ||
    !/^\d+$/.test(phoneNumberId) ||
    !/^\+?\d{7,15}$/.test(phone)
  ) {
    throw new Error("Business text delivery failed");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(`${KAPSO_API}/${phoneNumberId}/messages`, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: phone.replace(/^\+/, ""),
        ...message,
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error();
  } catch {
    throw new Error("Business text delivery failed");
  } finally {
    clearTimeout(timer);
  }
}
