type Env = Readonly<Record<string, string | undefined>>;
function required(env: Env, key: string, pattern = /^\S+$/): string {
  const value = env[key]?.trim();
  if (!value || !pattern.test(value)) throw new Error(`Revisa ${key}`);
  return value;
}
function common(env: Env) {
  if (!env.PAYMENTS_ENABLED || env.PAYMENTS_ENABLED === "0") return undefined;
  if (env.PAYMENTS_ENABLED !== "1" || !env.BUSINESS_ID)
    throw new Error("Revisa PAYMENTS_ENABLED y BUSINESS_ID");
  return {
    apiKeyId: required(env, "PEY_API_KEY_ID", /^[0-9A-HJKMNP-TV-Z]{26}$/),
    bankAccountId: required(
      env,
      "PEY_BANK_ACCOUNT_ID",
      /^[0-9A-HJKMNP-TV-Z]{26}$/,
    ),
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
  let bankNames: Record<string, string> = {};
  if (env.CEP_BANK_NAMES) {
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
    bankNames = parsed as Record<string, string>;
  }
  return {
    ...base,
    apiKey: mode === "live" ? required(env, "PEY_API_KEY") : "",
    reminderTemplate: env.KAPSO_TEMPLATE_RECORDATORIO ?? "",
    templateLanguage: env.KAPSO_TEMPLATE_LANGUAGE ?? "es_MX",
    mediaHosts: (env.KAPSO_MEDIA_HOSTS ?? "lookaside.fbsbx.com")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean),
    llm: env.LLM_API_KEY
      ? {
          apiKey: required(env, "LLM_API_KEY"),
          model: required(env, "LLM_MODEL"),
          audioModel: required(env, "LLM_AUDIO_MODEL"),
        }
      : undefined,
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
