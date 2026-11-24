import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("@yacayo/adapter-llm", () => {
  it("expone su nombre de paquete", () => {
    expect(packageName).toBe("@yacayo/adapter-llm");
  });
});
