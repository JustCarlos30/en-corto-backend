import {
  operatorDirectory,
  sendKapsoGoogleLink,
  sendKapsoPlan,
  sendKapsoText,
} from "@encorto/adapter-kapso";
import {
  GOOGLE_LINK_ANSWER,
  isGoogleLinkPrompt,
  isPlanPrompt,
  TYPE_ANSWER,
  type WebLoginStore,
} from "@encorto/application";
import { writePreview } from "./preview-outbox.js";

// Respuestas del bot a la operadora. Ya no hay enlace web de un uso: la web
// se abre con Google (ADR 0020).

export function createOperatorReply(options: {
  businessId: string;
  phoneNumberId: string;
  phones: readonly string[];
  mode: "preview" | "live";
  apiKey?: string;
  /** Cuentas y prospectos (ADR 0017): teléfono de quien no es operadora fija. */
  phoneOf?: (operatorId: string) => Promise<string | undefined>;
  /** operatorId sobre el número canónico (API_V1=on; ver operatorDirectory). */
  canonical?: boolean;
}): (operatorId: string, commandId: string, text: string) => Promise<void> {
  const directory = operatorDirectory(
    options.businessId,
    options.phoneNumberId,
    options.phones,
    { canonical: options.canonical === true },
  );
  const { mode, apiKey, phoneNumberId } = options;
  if (
    (mode !== "preview" && mode !== "live") ||
    (mode === "live" && !apiKey?.trim())
  ) {
    throw new Error("Business reply configuration failed");
  }
  return async (operatorId, commandId, text) => {
    try {
      const phone =
        directory.get(operatorId) ?? (await options.phoneOf?.(operatorId));
      if (!phone) throw new Error();
      if (mode === "preview") {
        await writePreview(
          operatorId,
          "reply",
          JSON.stringify({ id: commandId, text }),
        );
      } else if (isGoogleLinkPrompt(text)) {
        // Confirmación de «Vincular Google»: botones Sí vincular / No atados
        // a esta confirmación (su id viaja en el commandId «google-<id>»).
        await sendKapsoGoogleLink(
          apiKey ?? "",
          phoneNumberId,
          phone,
          text.replace(GOOGLE_LINK_ANSWER, ""),
          /^google-(.+)$/.exec(commandId)?.[1],
        ).catch(() => sendKapsoText(apiKey ?? "", phoneNumberId, phone, text));
      } else if (isPlanPrompt(text)) {
        // Botones Sí/No; si WhatsApp los rechaza, el mismo texto sin botones.
        const withButtons = text.replace(TYPE_ANSWER, "");
        await sendKapsoPlan(
          apiKey ?? "",
          phoneNumberId,
          phone,
          withButtons,
        ).catch(() => sendKapsoText(apiKey ?? "", phoneNumberId, phone, text));
      } else {
        await sendKapsoText(apiKey ?? "", phoneNumberId, phone, text);
      }
    } catch {
      throw new Error("Business reply delivery failed");
    }
  };
}

/**
 * Abre el almacén de Entrar con Google sin detener el worker: si faltan
 * permisos en Atlas (createIndex Unauthorized), «Vincular Google» contesta que
 * no está activado y los cobros y el chat siguen.
 */
export async function openOptionalWebLogin(
  open: () => Promise<WebLoginStore>,
  log: (message: string) => void = console.error,
): Promise<WebLoginStore | undefined> {
  try {
    return await open();
  } catch {
    log("Web login unavailable; Google login off");
    return undefined;
  }
}
