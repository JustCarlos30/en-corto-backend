import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("@yacayo/contracts", () => {
  it("expone su nombre de paquete", () => {
    expect(packageName).toBe("@yacayo/contracts");
  });
});
