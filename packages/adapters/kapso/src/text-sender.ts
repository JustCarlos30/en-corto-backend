import { KAPSO_API } from "./http.js";

// Mensajes de texto libres al operador (enlaces de acceso y avisos).

export async function sendKapsoLoginLink(
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  url: string,
): Promise<void> {
  try {
    await sendKapsoText(
      apiKey,
      phoneNumberId,
      phone,
      `Tu panel de pacientes y agenda (enlace de un solo uso): ${url}`,
    );
  } catch {
    throw new Error("Business login delivery failed");
  }
}

/** IDs fijos de los botones del plan; el decodificador solo acepta estos. */
export const PLAN_BUTTONS = { plan_si: "Sí", plan_no: "No" } as const;

/** Mensaje con botones Sí/No (WhatsApp: cuerpo de hasta 1024 caracteres). */
export async function sendKapsoPlan(
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  text: string,
): Promise<void> {
  if (text.length > 1024)
    return sendKapsoText(apiKey, phoneNumberId, phone, text);
  await postKapso(apiKey, phoneNumberId, phone, {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text },
      action: {
        buttons: [
          { type: "reply", reply: { id: "plan_si", title: "Sí, hazlo" } },
          { type: "reply", reply: { id: "plan_no", title: "No" } },
        ],
      },
    },
  });
}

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
