import { describe, expect, it } from "vitest";
import { readOperatorWhatsApp } from "./index.js";

describe("OPERATOR_WHATSAPP", () => {
  it("por omisión `full`: nada cambia si no se define", () => {
    expect(readOperatorWhatsApp({})).toBe("full");
    expect(readOperatorWhatsApp({ OPERATOR_WHATSAPP: "" })).toBe("full");
    expect(readOperatorWhatsApp({ OPERATOR_WHATSAPP: " full " })).toBe("full");
  });

  it("`pointer` deja el WhatsApp solo para pacientes", () => {
    expect(readOperatorWhatsApp({ OPERATOR_WHATSAPP: "pointer" })).toBe(
      "pointer",
    );
  });

  it("rechaza cualquier otro valor en lugar de adivinar", () => {
    for (const value of ["off", "POINTER", "on", "app"])
      expect(() => readOperatorWhatsApp({ OPERATOR_WHATSAPP: value })).toThrow(
        "OPERATOR_WHATSAPP",
      );
  });
});
