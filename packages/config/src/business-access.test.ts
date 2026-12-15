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
  it("lee BUSINESS_OPERATOR_EMAILS en minúsculas (api y worker) y rechaza lo mal formado", () => {
    expect(readApiConfig(live).business?.operatorEmails).toEqual([]);
    const env = {
      ...live,
      BUSINESS_OPERATOR_EMAILS: " Ana@Example.com , beto@example.com",
    };
    expect(readApiConfig(env).business?.operatorEmails).toEqual([
      "ana@example.com",
      "beto@example.com",
    ]);
    expect(readWorkerConfig(env).business?.operatorEmails).toEqual([
      "ana@example.com",
      "beto@example.com",
    ]);
    for (const bad of [
      "ana",
      "ana@example.com,ANA@example.com",
      "ana@localhost",
      "a b@example.com",
    ])
      expect(() =>
        readApiConfig({ ...live, BUSINESS_OPERATOR_EMAILS: bad }),
      ).toThrow("BUSINESS_OPERATOR_EMAILS");
  });
  it("CLABE reservada (D22): hash hex de 64 en minúsculas y hasta 4 correos; solo el api la lee", () => {
    const sha = "a".repeat(64);
    expect(readApiConfig(live).business).not.toHaveProperty("platformClabe");
    expect(
      readApiConfig({
        ...live,
        PLATFORM_CLABE_SHA256: sha,
        PLATFORM_CLABE_OWNER_EMAILS: " Duena@Example.com ,otra@example.com",
      }).business?.platformClabe,
    ).toEqual({
      sha256: sha,
      ownerEmails: ["duena@example.com", "otra@example.com"],
    });
    // Hash sin correos: nadie puede usarla. Correos sin hash: no hay reserva.
    expect(
      readApiConfig({ ...live, PLATFORM_CLABE_SHA256: sha }).business
        ?.platformClabe,
    ).toEqual({ sha256: sha, ownerEmails: [] });
    expect(
      readApiConfig({
        ...live,
        PLATFORM_CLABE_OWNER_EMAILS: "duena@example.com",
      }).business,
    ).not.toHaveProperty("platformClabe");
    for (const bad of ["A".repeat(64), "a".repeat(63), "012180000000000000"])
      expect(() =>
        readApiConfig({ ...live, PLATFORM_CLABE_SHA256: bad }),
      ).toThrow("PLATFORM_CLABE_SHA256");
    for (const bad of [
      "no-es-correo",
      "a@example.com,a@example.com",
      "a@example.com,b@example.com,c@example.com,d@example.com,e@example.com",
    ])
      expect(() =>
        readApiConfig({
          ...live,
          PLATFORM_CLABE_SHA256: sha,
          PLATFORM_CLABE_OWNER_EMAILS: bad,
        }),
      ).toThrow("PLATFORM_CLABE_OWNER_EMAILS");
    // El worker no la lee (ni la valida).
    expect(
      readWorkerConfig({ ...live, PLATFORM_CLABE_SHA256: "x" }).business,
    ).not.toHaveProperty("platformClabe");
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
