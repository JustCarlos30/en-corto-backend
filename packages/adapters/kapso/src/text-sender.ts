import { KAPSO_API } from "./http.js";

// Texto libre al WhatsApp de quien escribe (la respuesta «la app está en…»).
// Los IDs de botones siguen aquí porque el decodificador los reconoce.

/** IDs fijos de los botones del plan; el decodificador solo acepta estos. */
export const PLAN_BUTTONS = { plan_si: "Sí", plan_no: "No" } as const;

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
  const started = Date.now();
  // Una línea por envío fallido, sin teléfono ni texto: tipo de mensaje,
  // código HTTP (o timeout/red) y milisegundos.
  let status = "";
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
    status = `http=${response.status}`;
    if (!response.ok) throw new Error();
  } catch {
    console.error(
      `kapso send failed: type=${typeof message.type === "string" ? message.type.slice(0, 20) : "?"} ${status || (controller.signal.aborted ? "timeout=5s" : "network")} ms=${Date.now() - started}`,
    );
    throw new Error("Business text delivery failed");
  } finally {
    clearTimeout(timer);
  }
}
