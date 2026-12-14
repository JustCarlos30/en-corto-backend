import { describe, expect, it } from "vitest";
import { isTemplateName, templates } from "./index.js";

describe("@encorto/domain", () => {
  it("solo acepta los dos nombres exactos de plantilla", () => {
    expect(isTemplateName("recordatorio")).toBe(true);
    expect(isTemplateName("confirmacion")).toBe(true);
    for (const value of [
      null,
      undefined,
      {},
      1,
      "toString",
      "Recordatorio",
      "",
    ]) {
      expect(isTemplateName(value)).toBe(false);
    }
  });

  it("incluye dos mensajes estáticos y explícitos de cita de prueba", () => {
    expect(Object.keys(templates)).toEqual(["recordatorio", "confirmacion"]);
    for (const text of Object.values(templates)) {
      expect(text).toContain("PRUEBA:");
      expect(text).toContain("cita");
      expect(text).not.toMatch(/[{}]|https?:|pago|paciente/i);
      expect(text.length).toBeLessThan(120);
    }
  });
});
