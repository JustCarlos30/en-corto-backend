import type { Env } from "./env.js";

// Provisioned by the deployment operator, never by an incoming HTTP request.
export function readBusinessConfig(env: Env, mode: "preview" | "live") {
  const businessId = env.BUSINESS_ID;
  if (
    !businessId &&
    !env.BUSINESS_OPERATOR_PHONES &&
    !env.BUSINESS_PUBLIC_ORIGIN &&
    mode === "preview"
  )
    return undefined;
  if (!businessId || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(businessId))
    throw new Error("Revisa BUSINESS_ID");
  const phoneNumberId = env.KAPSO_PHONE_NUMBER_ID;
  if (!phoneNumberId || !/^\d+$/.test(phoneNumberId))
    throw new Error("Revisa KAPSO_PHONE_NUMBER_ID");
  const phones = (env.BUSINESS_OPERATOR_PHONES ?? "")
    .split(",")
    .map((n) => n.trim().replace(/^\+/, ""));
  if (
    phones.length > 16 ||
    new Set(phones).size !== phones.length ||
    phones.some((n) => !/^[1-9]\d{6,14}$/.test(n))
  )
    throw new Error("Revisa BUSINESS_OPERATOR_PHONES");
  const source = env.BUSINESS_PUBLIC_ORIGIN;
  if (!source || !URL.canParse(source))
    throw new Error("Revisa BUSINESS_PUBLIC_ORIGIN");
  const url = new URL(source);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (source !== url.origin && source !== `${url.origin}/`) ||
    (url.protocol !== "https:" &&
      !(mode === "preview" && loopback && url.protocol === "http:"))
  )
    throw new Error("Revisa BUSINESS_PUBLIC_ORIGIN");
  // Operadoras fijas que entran con Google (D19): correos verificados por
  // Google, separados por coma; se comparan en minúsculas. Opcional.
  const emails = (env.BUSINESS_OPERATOR_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (
    emails.length > 16 ||
    new Set(emails).size !== emails.length ||
    emails.some(
      (e) => e.length > 254 || !/^[^\s@,]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e),
    )
  )
    throw new Error("Revisa BUSINESS_OPERATOR_EMAILS");
  return {
    businessId,
    phoneNumberId,
    phones,
    operatorEmails: emails,
    origin: url.origin,
    mode,
    // Cuentas propias y alta sola (ADR 0017): el alta vive en /v1/signup.
    signup: env.BUSINESS_SIGNUP === "on",
  };
}

/**
 * CLABE reservada de la plataforma (D22). Opcional; solo la lee el api.
 * - PLATFORM_CLABE_SHA256: SHA-256 en hex minúsculas de la CLABE de 18
 *   dígitos (la CLABE en claro nunca va en la configuración).
 * - PLATFORM_CLABE_OWNER_EMAILS: correos de Google (verificados) que pueden
 *   usarla, separados por coma, máx. 4; sin ellos nadie puede usarla.
 * Sin hash no hay CLABE reservada (los correos solos no hacen nada).
 */
export function readPlatformClabe(env: Env) {
  const sha256 = (env.PLATFORM_CLABE_SHA256 ?? "").trim();
  if (sha256 && !/^[0-9a-f]{64}$/.test(sha256))
    throw new Error("Revisa PLATFORM_CLABE_SHA256");
  const ownerEmails = (env.PLATFORM_CLABE_OWNER_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (
    ownerEmails.length > 4 ||
    new Set(ownerEmails).size !== ownerEmails.length ||
    ownerEmails.some(
      (e) => e.length > 254 || !/^[^\s@,]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e),
    )
  )
    throw new Error("Revisa PLATFORM_CLABE_OWNER_EMAILS");
  return sha256 ? { sha256, ownerEmails } : undefined;
}
