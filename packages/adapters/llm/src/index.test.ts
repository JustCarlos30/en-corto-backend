import { describe, expect, it } from "vitest";
import { packageName } from "./index.js";

describe("@encorto/adapter-llm", () => {
  it("expone su nombre de paquete", () => {
    expect(packageName).toBe("@encorto/adapter-llm");
  });
});
