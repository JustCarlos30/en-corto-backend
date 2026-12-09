import { readBusinessConfig } from "./business-access.js";
import { readApiPayments, readWorkerPayments } from "./payments.js";

type Env = Readonly<Record<string, string | undefined>>;

function setting(env: Env, name: string, pattern: RegExp): string {
  const value = env[name]?.trim();
  if (!value || !pattern.test(value)) throw new Error(`Revisa ${name}`);
  return value;
}

function integer(
  env: Env,
  key: string,
  fallback: number,
  min: number,
  max: number,
) {
  const text = env[key] ?? String(fallback);
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < min || n > max)
    throw new Error(`Revisa ${key}`);
  return n;
}

function common(env: Env) {
  const mode = env.TEMPLATE_TEST_MODE ?? "preview";
  if (mode !== "preview" && mode !== "live")
    throw new Error("Revisa TEMPLATE_TEST_MODE");
  const mongoUri =
    env.MONGO_URI ?? "mongodb://mongo:27017/yacayo?replicaSet=rs0";
  if (!/^mongodb(?:\+srv)?:\/\/.+/.test(mongoUri))
    throw new Error("Revisa MONGO_URI");
  return { mongoUri, mode } as const;
}

function testChat(env: Env) {
  return {
    phoneNumberId: setting(env, "KAPSO_PHONE_NUMBER_ID", /^\d+$/),
    recipient: setting(env, "KAPSO_TEST_TO", /^\+?[1-9]\d{6,14}$/).replace(
      /^\+/,
      "",
    ),
  };
}

export function readApiConfig(env: Env) {
  const base = common(env);
  const business = readBusinessConfig(env, base.mode);
  const port = integer(env, "API_PORT", 3000, 1, 65535);
  const secret =
    business || env.KAPSO_WEBHOOK_SECRET
      ? setting(env, "KAPSO_WEBHOOK_SECRET", /^\S+$/)
      : undefined;
  const webhook =
    secret && (!business || env.KAPSO_TEST_TO)
      ? {
          ...testChat(env),
          mode: base.mode,
          secret,
        }
      : undefined;
  const exchangeLimits = business
    ? {
        perPeer: integer(env, "AUTH_EXCHANGE_PER_PEER", 10, 1, 1000),
        perBusiness: integer(env, "AUTH_EXCHANGE_PER_BUSINESS", 60, 1, 1000),
      }
    : undefined;
  if (exchangeLimits && exchangeLimits.perPeer > exchangeLimits.perBusiness) {
    throw new Error(
      "AUTH_EXCHANGE_PER_PEER debe ser menor o igual que AUTH_EXCHANGE_PER_BUSINESS",
    );
  }
  return {
    ...base,
    port,
    payments: readApiPayments(env),
    business:
      business && secret && exchangeLimits
        ? { ...business, secret, exchangeLimits }
        : undefined,
    ...(webhook ? { webhook } : {}),
    ...(!business && webhook
      ? { token: setting(env, "TEMPLATE_TEST_TOKEN", /^\S{32,}$/) }
      : {}),
  };
}

export function readWorkerConfig(env: Env) {
  const { mode, mongoUri } = common(env);
  const business = readBusinessConfig(env, mode);
  const pollMs = integer(env, "TEMPLATE_POLL_MS", 1000, 50, 60000);
  const testRecipient =
    business && env.KAPSO_TEST_TO ? testChat(env).recipient : undefined;
  if (mode === "preview")
    return {
      mode,
      mongoUri,
      pollMs,
      business,
      testRecipient,
      payments: readWorkerPayments(env, mode),
    } as const;
  const apiKey = setting(env, "KAPSO_API_KEY", /^\S+$/);
  return {
    mode,
    mongoUri,
    pollMs,
    testRecipient,
    payments: readWorkerPayments(env, mode),
    business: business ? { ...business, apiKey } : undefined,
    // A new business can sign in before it has a patient or approved templates.
    kapso: !env.KAPSO_TEST_TO
      ? undefined
      : {
          apiKey,
          ...testChat(env),
          language: setting(
            env,
            "KAPSO_TEMPLATE_LANGUAGE",
            /^[a-z]{2,3}(?:_[A-Z]{2})?$/,
          ),
          names: {
            recordatorio: setting(
              env,
              "KAPSO_TEMPLATE_RECORDATORIO",
              /^[a-z0-9_]+$/,
            ),
            confirmacion: setting(
              env,
              "KAPSO_TEMPLATE_CONFIRMACION",
              /^[a-z0-9_]+$/,
            ),
          },
        },
  } as const;
}
