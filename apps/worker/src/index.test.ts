import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("@yacayo/worker", () => {
  it("expone su nombre de paquete", () => {
    expect(packageName).toBe("@yacayo/worker");
  });
});
