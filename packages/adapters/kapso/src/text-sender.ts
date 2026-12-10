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

export async function sendKapsoText(
  apiKey: string,
  phoneNumberId: string,
  phone: string,
  text: string,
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
        type: "text",
        text: {
          body: text,
          preview_url: false,
        },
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
