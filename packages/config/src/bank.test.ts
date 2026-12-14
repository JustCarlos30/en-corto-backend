import { expect, it } from "vitest";
import { readBankRegistration } from "./bank.js";

it("registro de CLABE apagado por defecto y validado", () => {
  expect(readBankRegistration({}, "live")).toBeUndefined();
  expect(readBankRegistration({ BANK_REGISTRATION: "off" }, "live")).toBe(
    undefined,
  );
  expect(() =>
    readBankRegistration({ BANK_REGISTRATION: "si" }, "live"),
  ).toThrow("BANK_REGISTRATION");
  expect(() =>
    readBankRegistration(
      { BANK_REGISTRATION: "pey", BANK_ROUTING: "1" },
      "live",
    ),
  ).toThrow("BANK_ROUTING");
});

it("pey exige API key en live; preview nunca llama a pey", () => {
  expect(() =>
    readBankRegistration({ BANK_REGISTRATION: "pey" }, "live"),
  ).toThrow("PEY_API_KEY");
  expect(
    readBankRegistration(
      { BANK_REGISTRATION: "pey", PEY_API_KEY: "sk", BANK_ROUTING: "on" },
      "live",
    ),
  ).toEqual({ registrar: "pey", apiKey: "sk", routing: true });
  expect(
    readBankRegistration(
      { BANK_REGISTRATION: "pey", PEY_API_KEY: "sk" },
      "preview",
    ),
  ).toEqual({ registrar: "manual", routing: false });
  expect(
    readBankRegistration(
      { BANK_REGISTRATION: "manual", PEY_API_KEY: "sk" },
      "live",
    ),
  ).toEqual({ registrar: "manual", apiKey: "sk", routing: false });
});
