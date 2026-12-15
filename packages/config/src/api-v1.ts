import { readAppEventsConfig, readAppPushConfig } from "./app-events.js";
import { type Env, integer, required } from "./env.js";

// API v1 para la app móvil y el dashboard (docs/api/DECISIONS.md). Todo va
// detrás de API_V1=on: sin ella (o con `off`) el api y el worker se comportan
// exactamente como hoy y ninguna de estas variables se lee.

/** API_V1: `on` monta /v1 y sus tareas del worker; por omisión `off`. */
export function readApiV1(env: Env): boolean {
  const value = env.API_V1?.trim() || "off";
  if (value !== "on" && value !== "off") throw new Error("Revisa API_V1");
  return value === "on";
}

/**
 * TRUST_PROXY_HOPS: proxies de confianza delante del api (0 en local, 2 en
 * producción: CloudFront + ALB). Define la IP del cliente para los topes por
 * IP. Por omisión 0 (= `remoteAddress`).
 */
export function readTrustProxyHops(env: Env): number {
  return integer(env, "TRUST_PROXY_HOPS", 0, 0, 5);
}

/** APP_OTP_SECRET: HMAC de los códigos; 32+ bytes, la misma en api y worker. */
function otpSecret(env: Env): string {
  const value = required(env, "APP_OTP_SECRET");
  if (Buffer.byteLength(value) < 32) throw new Error("Revisa APP_OTP_SECRET");
  return value;
}

/** Nombre de plantilla de Kapso/Meta (minúsculas, dígitos y `_`). */
function template(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  if (value && !/^[a-z0-9_]{1,512}$/.test(value))
    throw new Error(`Revisa ${key}`);
  return value || undefined;
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * API_CORS_ORIGINS: orígenes del dashboard separados por coma. Cada uno debe
 * ser un origen exacto (`https://host[:puerto]`, sin ruta); `http` solo para
 * localhost.
 */
function corsOrigins(env: Env): string[] {
  const raw = env.API_CORS_ORIGINS?.trim();
  if (!raw) return [];
  const origins = raw.split(",").map((o) => o.trim());
  for (const origin of origins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error("Revisa API_CORS_ORIGINS");
    }
    const secure =
      url.protocol === "https:" ||
      (url.protocol === "http:" && LOCAL.has(url.hostname));
    if (!secure || url.origin !== origin)
      throw new Error("Revisa API_CORS_ORIGINS");
  }
  return [...new Set(origins)];
}

/** Configuración de /v1 en el api; undefined con API_V1 apagada. */
export function readApiV1Config(env: Env) {
  if (!readApiV1(env)) return undefined;
  const rateSecret = env.APP_RATE_SECRET?.trim();
  if (
    rateSecret !== undefined &&
    rateSecret !== "" &&
    Buffer.byteLength(rateSecret) < 16
  )
    throw new Error("Revisa APP_RATE_SECRET");
  const otpTemplate = template(env, "KAPSO_TEMPLATE_OTP");
  return {
    otpSecret: otpSecret(env),
    /** Sin ella, los topes usan KAPSO_WEBHOOK_SECRET (como `reserveExchange`). */
    ...(rateSecret ? { rateSecret } : {}),
    corsOrigins: corsOrigins(env),
    /** El api solo mira si hay plantilla (503 en live sin ella). */
    canSendOtp: Boolean(otpTemplate),
    eventsPollMs: readAppEventsConfig(env).pollMs,
  };
}

/** Configuración de las tareas v1 del worker; undefined con API_V1 apagada. */
export function readWorkerV1Config(env: Env) {
  if (!readApiV1(env)) return undefined;
  const otpTemplate = template(env, "KAPSO_TEMPLATE_OTP");
  const language = env.KAPSO_TEMPLATE_LANGUAGE?.trim() || "es_MX";
  return {
    otpSecret: otpSecret(env),
    ...(otpTemplate ? { otpTemplate: { name: otpTemplate, language } } : {}),
    /** EXPO_ACCESS_TOKEN, APP_PUSH_POLL_MS y KAPSO_TEMPLATE_YA_CAYO. */
    push: readAppPushConfig(env),
  };
}
