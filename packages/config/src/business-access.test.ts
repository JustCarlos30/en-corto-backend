import { describe, expect, it } from "vitest";
import { readApiConfig, readWorkerConfig } from "./index.js";

const live = {
  TEMPLATE_TEST_MODE: "live",
  BUSINESS_ID: "consultorio-a",
  BUSINESS_OPERATOR_PHONES: "+12025550199",
  BUSINESS_PUBLIC_ORIGIN: "https://empresa.example",
  KAPSO_PHONE_NUMBER_ID: "100",
  KAPSO_WEBHOOK_SECRET: "fixture",
  KAPSO_API_KEY: "fixture",
};
describe("alta de operadoras", () => {
  it("el enlace de vuelta usa el número público en formato E.164, no un ID de proveedor", () => {
    expect(
      readApiConfig({ ...live, BUSINESS_CHAT_PHONE: "12025550188" }).business
        ?.chatPhone,
    ).toBe("+12025550188");
    expect(() =>
      readApiConfig({ ...live, BUSINESS_CHAT_PHONE: "https://example.org" }),
    ).toThrow("BUSINESS_CHAT_PHONE");
  });
  it("aplica cuotas por minuto coherentes y no permite desactivar el límite", () => {
    expect(readApiConfig(live).business?.exchangeLimits).toEqual({
      perPeer: 10,
      perBusiness: 60,
    });
    expect(
      readApiConfig({
        ...live,
        AUTH_EXCHANGE_PER_PEER: "2",
        AUTH_EXCHANGE_PER_BUSINESS: "3",
      }).business?.exchangeLimits,
    ).toEqual({ perPeer: 2, perBusiness: 3 });
    expect(() =>
      readApiConfig({ ...live, AUTH_EXCHANGE_PER_PEER: "0" }),
    ).toThrow("AUTH_EXCHANGE_PER_PEER");
    expect(() =>
      readApiConfig({ ...live, AUTH_EXCHANGE_PER_BUSINESS: "5" }),
    ).toThrow("AUTH_EXCHANGE_PER_PEER");
  });
  it("permite iniciar sesión sin paciente, plantillas ni bearer compartido", () => {
    expect(readApiConfig(live)).toMatchObject({
      business: { businessId: "consultorio-a", phones: ["12025550199"] },
    });
    expect(readApiConfig(live)).not.toHaveProperty("token");
    expect(readWorkerConfig(live)).toMatchObject({
      mode: "live",
      business: { businessId: "consultorio-a" },
      kapso: undefined,
    });
  });
  it.each([
    "http://empresa.example",
    "https://empresa.example/auth",
    "https://bad.example@empresa.example",
    "https://empresa.example/?tenant=b",
  ])("rechaza origen público no canónico %s", (origin) => {
    expect(() =>
      readApiConfig({ ...live, BUSINESS_PUBLIC_ORIGIN: origin }),
    ).toThrow("BUSINESS_PUBLIC_ORIGIN");
  });
  it("no activa acceso público si el alta fue mal configurada", () => {
    expect(() =>
      readApiConfig({ ...live, BUSINESS_OPERATOR_PHONES: "" }),
    ).toThrow("BUSINESS_OPERATOR_PHONES");
    expect(() => readApiConfig({ ...live, KAPSO_WEBHOOK_SECRET: "" })).toThrow(
      "KAPSO_WEBHOOK_SECRET",
    );
  });
});
