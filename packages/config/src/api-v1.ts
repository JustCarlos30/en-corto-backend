import { readAppEventsConfig, readAppPushConfig } from "./app-events.js";
import { readBankRouting } from "./bank.js";
import { readDemoBudget } from "./demo-budget.js";
import { type Env, integer, required } from "./env.js";
import { readTestLoginUsers } from "./test-login.js";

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

/**
 * APP_OTP_SECRET: HMAC de los códigos de preview (D19); 32+ bytes. Solo la lee
 * el api.
 */
function otpSecret(env: Env): string {
  const value = required(env, "APP_OTP_SECRET");
  if (Buffer.byteLength(value) < 32) throw new Error("Revisa APP_OTP_SECRET");
  return value;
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
  // Entrar con correo, solo usuarios de prueba (D23). Solo la lee el api.
  const testLoginUsers = readTestLoginUsers(env);
  const demoBudget = readDemoBudget(env);
  // D26: cómo le llega la invitación al cliente. Solo importa si hay un
  // nombre de plantilla de invitación (las mismas variables del worker).
  const clientChannel: "template" | "window" =
    env.KAPSO_TEMPLATE_CITA?.trim() || env.KAPSO_TEMPLATE_CITA_HOY?.trim()
      ? "template"
      : "window";
  return {
    otpSecret: otpSecret(env),
    clientChannel,
    /** Sin ella, los topes usan KAPSO_WEBHOOK_SECRET (como `reserveExchange`). */
    ...(rateSecret ? { rateSecret } : {}),
    corsOrigins: corsOrigins(env),
    eventsPollMs: readAppEventsConfig(env).pollMs,
    ...(testLoginUsers.length > 0 ? { testLoginUsers } : {}),
    /** BANK_ROUTING=required: `Me.canCharge` es false hasta que la CLABE esté activa. */
    requireOwnAccount: readBankRouting(env) === "required",
    /** D41: tope de la demo; solo para `Me.demo` (el worker es quien topa). */
    ...(demoBudget ? { demoBudget } : {}),
  };
}

/** Configuración de las tareas v1 del worker; undefined con API_V1 apagada. */
export function readWorkerV1Config(env: Env) {
  if (!readApiV1(env)) return undefined;
  return {
    /** EXPO_ACCESS_TOKEN, APP_PUSH_POLL_MS y KAPSO_TEMPLATE_YA_CAYO. */
    push: readAppPushConfig(env),
  };
}
