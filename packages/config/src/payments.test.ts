import { expect, it } from "vitest";
import { readApiPayments, readWorkerPayments } from "./payments.js";

const common = {
  BUSINESS_ID: "test",
  PAYMENTS_ENABLED: "1",
  PEY_API_KEY_ID: "01AAAAAAAAAAAAAAAAAAAAAAAA",
  PEY_BANK_ACCOUNT_ID: "01BBBBBBBBBBBBBBBBBBBBBBBB",
};
it("requires a scoped business, IDs and service-specific credentials", () => {
  expect(readApiPayments({})).toBeUndefined();
  expect(() => readApiPayments(common)).toThrow("PEY_WEBHOOK_SECRET");
  expect(() => readWorkerPayments(common, "live")).toThrow("PEY_API_KEY");
  expect(readWorkerPayments(common, "preview")?.apiKey).toBe("");
  expect(() => readApiPayments({ ...common, BUSINESS_ID: "" })).toThrow();
  expect(() =>
    readApiPayments({ ...common, PEY_API_KEY_ID: "not-an-id" }),
  ).toThrow();
});
it("PEY IDs are optional but must be well formed when present", () => {
  const bare = { BUSINESS_ID: "test", PAYMENTS_ENABLED: "1" };
  const api = readApiPayments({ ...bare, PEY_WEBHOOK_SECRET: "whsec_x" });
  expect(api).toEqual({ secret: "whsec_x" });
  const worker = readWorkerPayments(bare, "preview");
  expect(worker).not.toHaveProperty("apiKeyId");
  expect(worker).not.toHaveProperty("bankAccountId");
  expect(() =>
    readWorkerPayments({ ...bare, PEY_BANK_ACCOUNT_ID: "bad" }, "preview"),
  ).toThrow("PEY_BANK_ACCOUNT_ID");
});
it("does not silently choose models and validates CEP configuration", () => {
  expect(() =>
    readWorkerPayments({ ...common, LLM_API_KEY: "key" }, "preview"),
  ).toThrow("LLM_MODEL");
  expect(() =>
    readWorkerPayments(
      { ...common, PAYMENT_RECEIVER_CLABE: "invalid" },
      "preview",
    ),
  ).toThrow();
  expect(() =>
    readWorkerPayments({ ...common, CEP_BANK_NAMES: "[]" }, "preview"),
  ).toThrow();
});
