import type { Env } from "./env.js";

// Tope de gasto de la demo por cuenta (D41). Lo leen el worker (mide y topa)
// y el api (solo `Me.demo`). Apagado sin DEMO_BUDGET_USD o con 0.
//
// - DEMO_BUDGET_USD: total de por vida por cuenta, en USD (p. ej. 4).
// - DEMO_BUDGET_EXEMPT_OPERATORS: operatorIds sin tope, separados por coma
//   (la dueña de la CLABE de la plataforma ya está exenta sin esto).
// - DEMO_PRICE_*: precios para estimar el costo. Por omisión, los de Claude
//   Sonnet 5.5 (USD por millón de tokens; la caché es la de 5 minutos) y
//   0.02 USD por plantilla de WhatsApp.

/** Por omisión: lista de precios de Claude Sonnet 5.5 y una plantilla de WhatsApp. */
export const DEMO_PRICE_DEFAULTS = {
  inputPerMTok: 2,
  outputPerMTok: 10,
  cacheWritePerMTok: 2.5,
  cacheReadPerMTok: 0.1,
  templateUsd: 0.02,
} as const;

/** Número decimal no negativo y acotado; el error nombra la variable. */
function usd(env: Env, key: string, fallback: number, max: number): number {
  const text = env[key]?.trim();
  if (!text) return fallback;
  const n = Number(text);
  if (!/^\d+(\.\d+)?$/.test(text) || !Number.isFinite(n) || n > max)
    throw new Error(`Revisa ${key}`);
  return n;
}

export function readDemoBudget(env: Env) {
  const budgetUsd = usd(env, "DEMO_BUDGET_USD", 0, 10_000);
  if (budgetUsd <= 0) return undefined;
  const exemptOperators = (env.DEMO_BUDGET_EXEMPT_OPERATORS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (
    exemptOperators.length > 50 ||
    exemptOperators.some((id) => !/^[\w:.-]{1,200}$/.test(id))
  )
    throw new Error("Revisa DEMO_BUDGET_EXEMPT_OPERATORS");
  const d = DEMO_PRICE_DEFAULTS;
  return {
    budgetUsd,
    exemptOperators,
    prices: {
      inputPerMTok: usd(env, "DEMO_PRICE_INPUT_MTOK_USD", d.inputPerMTok, 1000),
      outputPerMTok: usd(
        env,
        "DEMO_PRICE_OUTPUT_MTOK_USD",
        d.outputPerMTok,
        1000,
      ),
      cacheWritePerMTok: usd(
        env,
        "DEMO_PRICE_CACHE_WRITE_MTOK_USD",
        d.cacheWritePerMTok,
        1000,
      ),
      cacheReadPerMTok: usd(
        env,
        "DEMO_PRICE_CACHE_READ_MTOK_USD",
        d.cacheReadPerMTok,
        1000,
      ),
      templateUsd: usd(env, "DEMO_PRICE_TEMPLATE_USD", d.templateUsd, 10),
    },
  };
}
