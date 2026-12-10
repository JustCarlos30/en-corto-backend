import { type Env, required } from "./env.js";
import { readLlmConfig } from "./llm.js";

// Cobros con PEY y verificación CEP; desactivados salvo PAYMENTS_ENABLED=1.

function common(env: Env) {
  if (!env.PAYMENTS_ENABLED || env.PAYMENTS_ENABLED === "0") return undefined;
  if (env.PAYMENTS_ENABLED !== "1" || !env.BUSINESS_ID)
    throw new Error("Revisa PAYMENTS_ENABLED y BUSINESS_ID");
  // Opcionales: sin bankAccountId el cobro va a la cuenta CoDi ligada a la API
  // key en pey; sin apiKeyId el webhook no compara ese dato (quedan la firma y
  // la consulta del pago con la API key).
  const id = (name: string) =>
    env[name] ? required(env, name, /^[0-9A-HJKMNP-TV-Z]{26}$/) : undefined;
  const apiKeyId = id("PEY_API_KEY_ID");
  const bankAccountId = id("PEY_BANK_ACCOUNT_ID");
  return {
    ...(apiKeyId ? { apiKeyId } : {}),
    ...(bankAccountId ? { bankAccountId } : {}),
  };
}

/** Mapa opcional clave SPEI de 5 dígitos → nombre de banco para CEP. */
function readBankNames(env: Env): Record<string, string> {
  if (!env.CEP_BANK_NAMES) return {};
  const parsed: unknown = JSON.parse(env.CEP_BANK_NAMES);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Object.entries(parsed).every(
      ([key, value]) =>
        /^\d{5}$/.test(key) &&
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= 100,
    )
  )
    throw new Error("Revisa CEP_BANK_NAMES");
  return parsed as Record<string, string>;
}

export function readApiPayments(env: Env) {
  const base = common(env);
  return base
    ? { ...base, secret: required(env, "PEY_WEBHOOK_SECRET") }
    : undefined;
}

export function readWorkerPayments(env: Env, mode: "preview" | "live") {
  const base = common(env);
  if (!base) return undefined;
  const bankNames = readBankNames(env);
  return {
    ...base,
    apiKey: mode === "live" ? required(env, "PEY_API_KEY") : "",
    reminderTemplate: env.KAPSO_TEMPLATE_RECORDATORIO ?? "",
    // Flujo de cita: Aprobar invita al paciente y él elige monto y pago.
    patientFlow: env.PATIENT_FLOW === "on",
    appointmentTemplates: {
      apartar: env.KAPSO_TEMPLATE_CITA ?? "",
      recordatorio: env.KAPSO_TEMPLATE_CITA_RECORDATORIO ?? "",
    },
    templateLanguage: env.KAPSO_TEMPLATE_LANGUAGE ?? "es_MX",
    mediaHosts: (env.KAPSO_MEDIA_HOSTS ?? "lookaside.fbsbx.com")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
    llm: readLlmConfig(env),
    cep: env.PAYMENT_RECEIVER_CLABE
      ? {
          clabe: required(env, "PAYMENT_RECEIVER_CLABE", /^\d{18}$/),
          bankCode: required(env, "PAYMENT_RECEIVER_BANK_CODE", /^\d{5}$/),
          bankName: required(env, "PAYMENT_RECEIVER_BANK_NAME", /^.{1,100}$/),
          bankNames,
        }
      : undefined,
  };
}
