import type { Env } from "./env.js";

// Provisioned by the deployment operator, never by an incoming HTTP request.
export function readBusinessConfig(env: Env, mode: "preview" | "live") {
  const businessId = env.BUSINESS_ID;
  if (
    !businessId &&
    !env.BUSINESS_OPERATOR_PHONES &&
    !env.BUSINESS_PUBLIC_ORIGIN &&
    !env.BUSINESS_CHAT_PHONE &&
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
  const chatPhone = env.BUSINESS_CHAT_PHONE?.trim().replace(/^\+/, "");
  if (
    env.BUSINESS_CHAT_PHONE &&
    (!chatPhone || !/^[1-9]\d{6,14}$/.test(chatPhone))
  )
    throw new Error("Revisa BUSINESS_CHAT_PHONE");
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
  return {
    businessId,
    phoneNumberId,
    phones,
    origin: url.origin,
    mode,
    // Prospectos y alta sola (ADR 0017): cualquier número puede escribirle al bot.
    signup: env.BUSINESS_SIGNUP === "on",
    ...(chatPhone ? { chatPhone: `+${chatPhone}` } : {}),
  };
}
