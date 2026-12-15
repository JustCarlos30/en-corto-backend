import { type Env, required } from "./env.js";
import { readLlmConfig } from "./llm.js";

// Cobros con PEY; desactivados salvo PAYMENTS_ENABLED=1.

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

export function readApiPayments(env: Env) {
  const base = common(env);
  return base
    ? { ...base, secret: required(env, "PEY_WEBHOOK_SECRET") }
    : undefined;
}

export function readWorkerPayments(env: Env, mode: "preview" | "live") {
  const base = common(env);
  if (!base) return undefined;
  return {
    ...base,
    apiKey: mode === "live" ? required(env, "PEY_API_KEY") : "",
    reminderTemplate: env.KAPSO_TEMPLATE_RECORDATORIO ?? "",
    // Flujo de cita: Aprobar invita al paciente y él elige monto y pago.
    patientFlow: env.PATIENT_FLOW === "on",
    appointmentTemplates: {
      apartar: env.KAPSO_TEMPLATE_CITA ?? "",
      // Confirmación de una cita de hoy (nombre, negocio, hora), D25.
      apartarHoy: env.KAPSO_TEMPLATE_CITA_HOY ?? "",
      recordatorio: env.KAPSO_TEMPLATE_CITA_RECORDATORIO ?? "",
      // Cita de hoy que sigue sin confirmar (nombre, negocio, hora), D25.
      recordatorioHoy: env.KAPSO_TEMPLATE_CITA_RECORDATORIO_HOY ?? "",
    },
    templateLanguage: env.KAPSO_TEMPLATE_LANGUAGE ?? "es_MX",
    llm: readLlmConfig(env),
  };
}
