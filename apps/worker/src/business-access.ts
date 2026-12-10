import { createHash, randomBytes } from "node:crypto";
import {
  operatorDirectory,
  sendKapsoLoginLink,
  sendKapsoPlan,
  sendKapsoText,
} from "@yacayo/adapter-kapso";
import {
  type BusinessAuthStore,
  LOGIN_LINK_MS,
  TYPE_ANSWER,
  isPlanPrompt,
} from "@yacayo/application";
import { writePreview } from "./preview-outbox.js";

const processingStores = new WeakSet<BusinessAuthStore>();
const processingOperators = new Set<string>();

export function createOperatorReply(options: {
  businessId: string;
  phoneNumberId: string;
  phones: readonly string[];
  mode: "preview" | "live";
  apiKey?: string;
  /** Cuentas y prospectos (ADR 0017): teléfono de quien no es operadora fija. */
  phoneOf?: (operatorId: string) => Promise<string | undefined>;
}): (operatorId: string, commandId: string, text: string) => Promise<void> {
  const directory = operatorDirectory(
    options.businessId,
    options.phoneNumberId,
    options.phones,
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

export async function processNextBusinessLogin(
  store: BusinessAuthStore,
  options: {
    businessId: string;
    phoneNumberId: string;
    phones: readonly string[];
    origin: string;
    mode: "preview" | "live";
    apiKey?: string;
  },
): Promise<boolean> {
  if (processingStores.has(store)) return false;
  processingStores.add(store);
  let lockedOperator: string | undefined;
  try {
    const { businessId, phoneNumberId, origin, mode, apiKey } = options;
    const directory = operatorDirectory(
      businessId,
      phoneNumberId,
      options.phones,
    );
    const parsedOrigin = new URL(origin);
    if (
      parsedOrigin.origin !== origin ||
      !["https:", "http:"].includes(parsedOrigin.protocol) ||
      (mode !== "preview" && mode !== "live") ||
      (mode === "live" && !apiKey?.trim())
    ) {
      throw new Error();
    }
    const request = await store.claimLogin(new Date());
    if (!request) return false;
    const phone = directory.get(request.operatorId);
    // Revoked identities and overlapping requests are consumed without delivery.
    if (!phone || processingOperators.has(request.operatorId)) return true;
    lockedOperator = request.operatorId;
    processingOperators.add(lockedOperator);
    const token = randomBytes(32).toString("base64url");
    const linkHash = createHash("sha256").update(token).digest("hex");
    const now = new Date();
    if (
      !(await store.issueLink(
        request.requestId,
        linkHash,
        now,
        new Date(now.getTime() + LOGIN_LINK_MS),
      ))
    ) {
      return true;
    }
    // Persist the one-shot issuance before attempting delivery. Never retry an uncertain send.
    const url = `${origin}/acceso#${token}`;
    if (mode === "preview") await writePreview(request.operatorId, "link", url);
    else await sendKapsoLoginLink(apiKey ?? "", phoneNumberId, phone, url);
    return true;
  } catch {
    throw new Error("Business login processing failed");
  } finally {
    if (lockedOperator) processingOperators.delete(lockedOperator);
    processingStores.delete(store);
  }
}
