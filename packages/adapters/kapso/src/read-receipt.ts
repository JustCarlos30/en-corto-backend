import { WA_MESSAGE_ID } from "@encorto/application";
import { KAPSO_API } from "./http.js";

// Palomitas azules y «escribiendo…» (D28): marca como leído un mensaje que
// recibió nuestro número y, si se va a contestar, muestra el indicador de
// escritura (WhatsApp lo quita al mandar la respuesta o a los ~25 s).
// Mejor esfuerzo: nunca lanza; una falla se reporta a `onError` sin datos
// personales (ni el id del mensaje ni texto).

const READ_TIMEOUT_MS = 2_500;

export async function postKapsoReadReceipt(options: {
  apiKey: string;
  phoneNumberId: string;
  waMessageId: string;
  typing: boolean;
  onError?: (reason: string) => void;
}): Promise<void> {
  const { apiKey, phoneNumberId, waMessageId, typing, onError } = options;
  if (
    !apiKey.trim() ||
    !/^\d+$/.test(phoneNumberId) ||
    !WA_MESSAGE_ID.test(waMessageId)
  ) {
    onError?.("invalid");
    return;
  }
  try {
    const response = await fetch(`${KAPSO_API}/${phoneNumberId}/messages`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        status: "read",
        message_id: waMessageId,
        ...(typing ? { typing_indicator: { type: "text" } } : {}),
      }),
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) onError?.(`status=${response.status}`);
  } catch (error) {
    const name =
      error instanceof Error && /^[\w.-]{1,60}$/.test(error.name)
        ? error.name
        : "Error";
    onError?.(`error=${name}`);
  }
}
