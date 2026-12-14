import { describe, expect, it } from "vitest";
import { canonicalWhatsAppPhone, normalizePhone } from "./index.js";

describe("teléfono canónico de la operadora", () => {
  it.each([
    "5599998888",
    "525599998888",
    "5215599998888",
    "+52 55 9999 8888",
    "+521 (55) 9999-8888",
  ])("%s → 525599998888", (raw) => {
    expect(canonicalWhatsAppPhone(raw)).toBe("525599998888");
    expect(normalizePhone(raw)).toBe("5599998888");
  });

  it("otros países quedan con sus dígitos", () => {
    expect(canonicalWhatsAppPhone("+1 555 555 0100")).toBe("15555550100");
    expect(canonicalWhatsAppPhone("447700900123")).toBe("447700900123");
  });
});
