import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("@yacayo/application", () => {
  it("expone su nombre de paquete", () => {
    expect(packageName).toBe("@yacayo/application");
  });
});
