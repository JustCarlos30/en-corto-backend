import { describe, expect, it } from "vitest";
import { readApiConfig, readWorkerConfig } from "./index.js";

describe("@encorto/config", () => {
  it("arranca en preview incluso sin credenciales y no las propaga", () => {
    expect(readWorkerConfig({ KAPSO_API_KEY: "ignored" })).not.toHaveProperty(
      "kapso",
    );
    expect(readApiConfig({ TEMPLATE_TEST_TOKEN: "ignored" })).toMatchObject({
      mode: "preview",
      port: 3000,
    });
    expect(
      readApiConfig({ TEMPLATE_TEST_TOKEN: "ignored" }),
    ).not.toHaveProperty("token");
  });
  it("rechaza modo desconocido o live sin autenticación", () => {
    expect(() => readWorkerConfig({ TEMPLATE_TEST_MODE: "lve" })).toThrow(
      "TEMPLATE_TEST_MODE",
    );
    expect(() => readApiConfig({ TEMPLATE_TEST_MODE: "live" })).toThrow(
      "BUSINESS_ID",
    );
    expect(() => readWorkerConfig({ TEMPLATE_TEST_MODE: "live" })).toThrow(
      "BUSINESS_ID",
    );
  });
  it("habilitar recepción exige identidad del chat y token, pero no la API key de envío", () => {
    const env = {
      KAPSO_WEBHOOK_SECRET: "secreto-de-prueba",
      KAPSO_PHONE_NUMBER_ID: "123",
      KAPSO_TEST_TO: "+12025550100",
    };
    expect(readApiConfig({})).not.toHaveProperty("webhook");
    expect(() => readApiConfig(env)).toThrow("TEMPLATE_TEST_TOKEN");
    expect(
      readApiConfig({ ...env, TEMPLATE_TEST_TOKEN: "x".repeat(32) }).webhook,
    ).toEqual({
      secret: env.KAPSO_WEBHOOK_SECRET,
      phoneNumberId: "123",
      recipient: "12025550100",
      mode: "preview",
    });
  });
  it("normaliza un solo destinatario y rechaza listas antes de conectar", () => {
    const env = {
      TEMPLATE_TEST_MODE: "live",
      KAPSO_API_KEY: "test",
      BUSINESS_ID: "consultorio",
      BUSINESS_OPERATOR_PHONES: "12025550199",
      BUSINESS_PUBLIC_ORIGIN: "https://empresa.example",
      KAPSO_PHONE_NUMBER_ID: "123",
      KAPSO_TEST_TO: "+12025550100",
      KAPSO_TEMPLATE_LANGUAGE: "es_MX",
      KAPSO_TEMPLATE_RECORDATORIO: "test_recordatorio",
      KAPSO_TEMPLATE_CONFIRMACION: "test_confirmacion",
    };
    expect(readWorkerConfig(env)).toMatchObject({
      mode: "live",
      kapso: { recipient: "12025550100" },
    });
    expect(() =>
      readWorkerConfig({ ...env, KAPSO_TEST_TO: "12025550100,12025550101" }),
    ).toThrow("KAPSO_TEST_TO");
  });
});
