import { MongoServerError } from "mongodb";
import { describe, expect, it } from "vitest";
import { storeFailure } from "./store-failure.js";

describe("storeFailure", () => {
  it("names the Mongo code and the collection, never the full message", () => {
    const error = new MongoServerError({
      message:
        'not authorized on yacayo to execute command { createIndexes: "app_events", indexes: [ { key: { secret: 1 } } ] }',
      code: 13,
      codeName: "Unauthorized",
    });
    expect(storeFailure(error)).toBe("Unauthorized (13), colección app_events");
    expect(storeFailure(error)).not.toContain("secret");
  });
  it("falls back to the error name", () => {
    expect(storeFailure(new TypeError("mongodb://user:pass@host"))).toBe(
      "TypeError",
    );
    expect(storeFailure(undefined)).toBe("Error");
  });
});
