import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("@yacayo/config", () => {
  it("expone su nombre de paquete", () => {
    expect(packageName).toBe("@yacayo/config");
  });
});
