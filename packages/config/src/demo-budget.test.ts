import { describe, expect, it } from "vitest";
import { DEMO_PRICE_DEFAULTS, readDemoBudget } from "./demo-budget.js";

describe("readDemoBudget (D36)", () => {
  it("apagado sin DEMO_BUDGET_USD o con 0", () => {
    expect(readDemoBudget({})).toBeUndefined();
    expect(readDemoBudget({ DEMO_BUDGET_USD: "" })).toBeUndefined();
    expect(readDemoBudget({ DEMO_BUDGET_USD: "0" })).toBeUndefined();
    expect(readDemoBudget({ DEMO_BUDGET_USD: "0.0" })).toBeUndefined();
  });

  it("con tope: precios por omisión de Sonnet 5.5 y 0.02 por plantilla", () => {
    expect(readDemoBudget({ DEMO_BUDGET_USD: "4" })).toEqual({
      budgetUsd: 4,
      exemptOperators: [],
      prices: {
        inputPerMTok: 2,
        outputPerMTok: 10,
        cacheWritePerMTok: 2.5,
        cacheReadPerMTok: 0.1,
        templateUsd: 0.02,
      },
    });
    expect(DEMO_PRICE_DEFAULTS.templateUsd).toBe(0.02);
  });

  it("precios y exentas configurables", () => {
    const config = readDemoBudget({
      DEMO_BUDGET_USD: "3.5",
      DEMO_BUDGET_EXEMPT_OPERATORS: " op-a , op-b ,",
      DEMO_PRICE_INPUT_MTOK_USD: "3",
      DEMO_PRICE_OUTPUT_MTOK_USD: "15",
      DEMO_PRICE_CACHE_WRITE_MTOK_USD: "3.75",
      DEMO_PRICE_CACHE_READ_MTOK_USD: "0.3",
      DEMO_PRICE_TEMPLATE_USD: "0.05",
    });
    expect(config?.budgetUsd).toBe(3.5);
    expect(config?.exemptOperators).toEqual(["op-a", "op-b"]);
    expect(config?.prices).toEqual({
      inputPerMTok: 3,
      outputPerMTok: 15,
      cacheWritePerMTok: 3.75,
      cacheReadPerMTok: 0.3,
      templateUsd: 0.05,
    });
  });

  it("rechaza valores inválidos nombrando la variable", () => {
    expect(() => readDemoBudget({ DEMO_BUDGET_USD: "-1" })).toThrow(
      "DEMO_BUDGET_USD",
    );
    expect(() => readDemoBudget({ DEMO_BUDGET_USD: "cuatro" })).toThrow(
      "DEMO_BUDGET_USD",
    );
    expect(() =>
      readDemoBudget({ DEMO_BUDGET_USD: "4", DEMO_PRICE_TEMPLATE_USD: "x" }),
    ).toThrow("DEMO_PRICE_TEMPLATE_USD");
    expect(() =>
      readDemoBudget({
        DEMO_BUDGET_USD: "4",
        DEMO_BUDGET_EXEMPT_OPERATORS: "a b",
      }),
    ).toThrow("DEMO_BUDGET_EXEMPT_OPERATORS");
  });
});
