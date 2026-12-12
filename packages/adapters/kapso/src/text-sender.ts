import { KAPSO_API } from "./http.js";

// Mensajes de texto libres al operador (respuestas, planes y avisos).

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

/** Mensaje con dos botones (WhatsApp: cuerpo de hasta 1024 caracteres). */
async function sendKapsoButtons(
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  text: string,
  buttons: readonly { id: string; title: string }[],
): Promise<void> {
  if (text.length > 1024)
    return sendKapsoText(apiKey, phoneNumberId, phone, text);
  await postKapso(apiKey, phoneNumberId, phone, {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text },
      action: {
        buttons: buttons.map((reply) => ({ type: "reply", reply })),
      },
    },
  });
}

/** Plan del asistente con botones Sí/No. */
export const sendKapsoPlan = (
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  text: string,
) =>
  sendKapsoButtons(apiKey, phoneNumberId, phone, text, [
    { id: "plan_si", title: "Sí, hazlo" },
    { id: "plan_no", title: "No" },
  ]);

/**
 * Confirmación de «Vincular Google» con botones Sí vincular / No. Con
 * `promptId`, los botones llevan el id de esta confirmación.
 */
export const sendKapsoGoogleLink = (
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  text: string,
  promptId?: string,
) => {
  const suffix =
    promptId && GOOGLE_PROMPT_BUTTON.test(`google_si:${promptId}`)
      ? `:${promptId}`
      : "";
  return sendKapsoButtons(apiKey, phoneNumberId, phone, text, [
    { id: `google_si${suffix}`, title: "Sí, vincular" },
    { id: `google_no${suffix}`, title: "No" },
  ]);
};

/** Marca el mensaje como leído y muestra «escribiendo…» (hasta 25 s o la respuesta). */
export async function sendKapsoTyping(
  apiKey: string,
  phoneNumberId: string,
  messageId: string,
): Promise<void> {
  if (!apiKey.trim() || !/^\d+$/.test(phoneNumberId)) throw new Error();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const response = await fetch(`${KAPSO_API}/${phoneNumberId}/messages`, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        status: "read",
        message_id: messageId,
        typing_indicator: { type: "text" },
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error();
  } finally {
    clearTimeout(timer);
  }
}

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
