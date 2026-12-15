import { readBaseConfig } from "./base.js";
import { readBusinessConfig, readPlatformClabe } from "./business-access.js";
import { readConnectionsConfig } from "./connections.js";
import { type Env, integer, required } from "./env.js";
import { readApiPayments } from "./payments.js";
import { readTestChat } from "./templates.js";

// Configuración del proceso HTTP (webhooks, acceso de empresa y pagos).

export function readApiConfig(env: Env) {
  const base = readBaseConfig(env);
  const business = readBusinessConfig(env, base.mode);
  // CLABE reservada de la plataforma (D22): solo el api la usa.
  const platformClabe = business ? readPlatformClabe(env) : undefined;
  const port = integer(env, "API_PORT", 3000, 1, 65535);
  const secret =
    business || env.KAPSO_WEBHOOK_SECRET
      ? required(env, "KAPSO_WEBHOOK_SECRET", /^\S+$/)
      : undefined;
  const webhook =
    secret && (!business || env.KAPSO_TEST_TO)
      ? {
          ...readTestChat(env),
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
    connections: readConnectionsConfig(env, "api"),
    business:
      business && secret && exchangeLimits
        ? {
            ...business,
            secret,
            exchangeLimits,
            ...(platformClabe ? { platformClabe } : {}),
          }
        : undefined,
    ...(webhook ? { webhook } : {}),
    ...(!business && webhook
      ? { token: required(env, "TEMPLATE_TEST_TOKEN", /^\S{32,}$/) }
      : {}),
  };
}
