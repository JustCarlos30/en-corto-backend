// Tope de gasto de la demo por cuenta (D36). Cada cuenta propia (ADR 0017)
// acumula en `accounts.demoSpendMicros` lo que cuesta atenderla: cada llamada
// al modelo (tokens × precio) y cada plantilla de WhatsApp que se manda por
// ella. Al llegar a DEMO_BUDGET_USD (total de por vida) el equipo deja de
// llamar al modelo y no salen más plantillas; los cobros en curso, webhooks,
// push y SSE siguen igual.
//
// - Apagado por omisión: sin DEMO_BUDGET_USD (o en 0) no se crea nada y no
//   cambia ningún comportamiento.
// - Nunca se topa a la dueña de la CLABE de la plataforma
//   (`platformClabeOwner`), ni a los ids de DEMO_BUDGET_EXEMPT_OPERATORS, ni a
//   las operadoras fijas (no tienen cuenta: no hay dónde medir).
// - La revisión va antes de cada llamada y de cada plantilla, y el costo se
//   suma después: la llamada que cruza el tope se termina, así que el gasto
//   puede pasarse por una llamada (o una plantilla). Es aceptable.
// - Si leer la cuenta falla, se deja pasar (no se rompe el flujo por una
//   lectura) y queda una línea en el log.
import type { Account, AccountStore } from "../ports/account-store.js";

/** Lo que ve la profesional en el chat cuando llega al tope. */
export const DEMO_LIMIT_REPLY =
  "Llegaste al límite de la demo. Escríbenos para seguir.";

/** Motivo (en palabras de la profesional) de un aviso al cliente que no salió. */
export const DEMO_LIMIT_REASON =
  "llegaste al límite de la demo y ya no se mandan plantillas de WhatsApp (escríbenos para seguir)";

/** `usage` de una respuesta de la API de Claude (campos que cuestan). */
export type LlmUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};

/** Precios en USD: por millón de tokens y por plantilla enviada. */
export type DemoPrices = {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Escritura de caché de 5 minutos. */
  cacheWritePerMTok: number;
  cacheReadPerMTok: number;
  templateUsd: number;
};

export type DemoBudgetConfig = {
  /** Total de por vida por cuenta, en USD; > 0. */
  budgetUsd: number;
  /** operatorIds que nunca se topan. */
  exemptOperators: readonly string[];
  prices: DemoPrices;
};

/** Micro-dólares (entero) de una respuesta del modelo. */
export function llmCostMicros(usage: LlmUsage, prices: DemoPrices): number {
  const n = (v: number | null | undefined) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  // tokens × USD/MTok = micro-dólares.
  const micros =
    n(usage.input_tokens) * prices.inputPerMTok +
    n(usage.output_tokens) * prices.outputPerMTok +
    n(usage.cache_creation_input_tokens) * prices.cacheWritePerMTok +
    n(usage.cache_read_input_tokens) * prices.cacheReadPerMTok;
  return Math.max(0, Math.round(micros));
}

export const usdToMicros = (usd: number) => Math.round(usd * 1_000_000);

export type DemoStatus = {
  capped: boolean;
  spentUsd: number;
  budgetUsd: number;
};

/**
 * Estado de la demo de una cuenta, o null si no aplica: sin tope configurado,
 * sin cuenta propia (fija) o cuenta exenta.
 */
export function demoStatus(
  account: Pick<
    Account,
    "operatorId" | "platformClabeOwner" | "demoSpendMicros"
  > | null,
  config: DemoBudgetConfig | undefined,
): DemoStatus | null {
  if (!account || !config || !(config.budgetUsd > 0)) return null;
  if (isExempt(account, config)) return null;
  const spent = account.demoSpendMicros ?? 0;
  const budget = usdToMicros(config.budgetUsd);
  return {
    capped: spent >= budget,
    spentUsd: Math.round(spent / 10_000) / 100,
    budgetUsd: config.budgetUsd,
  };
}

const isExempt = (
  account: Pick<Account, "operatorId" | "platformClabeOwner">,
  config: DemoBudgetConfig,
) =>
  account.platformClabeOwner === true ||
  config.exemptOperators.includes(account.operatorId);

/** Puerta de plantillas de WhatsApp (flujo de cita, recordatorios, «¡Ya cayó!»). */
export type TemplateBudget = {
  /** false: la cuenta llegó al tope; esa plantilla no sale. */
  allowed(operatorId: string): Promise<boolean>;
  /** WhatsApp aceptó una plantilla de esa cuenta: suma su costo. */
  spent(operatorId: string): Promise<void>;
};

/** Medidor del modelo para una sola operadora (va en cada `PlannerRequest`). */
export type LlmBudget = {
  /** false: ya no se llama al modelo. */
  allow(): Promise<boolean>;
  /** Suma el costo de una respuesta. */
  record(usage: LlmUsage): Promise<void>;
};

export type DemoBudget = TemplateBudget & {
  capped(operatorId: string): Promise<boolean>;
  /** Medidor del modelo atado a una operadora. */
  llm(operatorId: string): LlmBudget;
};

/**
 * Medidor y tope de la demo; undefined si DEMO_BUDGET_USD no está definido
 * (o es 0): la función queda apagada y nadie la consulta.
 */
export function createDemoBudget(d: {
  config: DemoBudgetConfig | undefined;
  accounts: Pick<AccountStore, "get" | "addDemoSpend">;
  now?: () => Date;
  /** Una línea sin datos personales (solo el operatorId). */
  log?: (line: string) => void;
}): DemoBudget | undefined {
  const { config, accounts } = d;
  const addDemoSpend = accounts.addDemoSpend?.bind(accounts);
  if (!config || !(config.budgetUsd > 0) || !addDemoSpend) return undefined;
  const now = d.now ?? (() => new Date());
  const log = d.log ?? ((line: string) => console.error(line));
  const budget = usdToMicros(config.budgetUsd);
  const capped = async (operatorId: string) => {
    if (config.exemptOperators.includes(operatorId)) return false;
    try {
      return (
        demoStatus(await accounts.get(operatorId), config)?.capped ?? false
      );
    } catch {
      log("Demo budget unavailable; allowing: read failed");
      return false;
    }
  };
  const add = async (operatorId: string, micros: number) => {
    if (micros <= 0) return;
    try {
      const after = await addDemoSpend(operatorId, micros, now());
      if (!after || isExempt(after, config)) return;
      const total = after.demoSpendMicros ?? 0;
      // Una sola línea: la suma que cruzó el tope.
      if (total >= budget && total - micros < budget)
        log(`Demo budget reached: operatorId=${operatorId}`);
    } catch {
      log("Demo budget not recorded: write failed");
    }
  };
  const templateMicros = usdToMicros(config.prices.templateUsd);
  return {
    capped,
    allowed: async (operatorId) => !(await capped(operatorId)),
    spent: (operatorId) => add(operatorId, templateMicros),
    llm: (operatorId) => ({
      allow: async () => !(await capped(operatorId)),
      record: (usage) => add(operatorId, llmCostMicros(usage, config.prices)),
    }),
  };
}

/** ¿Puede salir una plantilla de esa cuenta? Sin puerta: sí. */
export async function templateAllowed(
  templates: TemplateBudget | undefined,
  operatorId: string,
): Promise<boolean> {
  if (!templates) return true;
  return templates.allowed(operatorId).catch(() => true);
}

/** Suma el costo de una plantilla aceptada; nunca lanza. */
export async function templateSpent(
  templates: TemplateBudget | undefined,
  operatorId: string,
): Promise<void> {
  await templates?.spent(operatorId).catch(() => undefined);
}
