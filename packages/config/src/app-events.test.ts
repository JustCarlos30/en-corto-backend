import { describe, expect, it } from "vitest";
import { readAppEventsConfig, readAppPushConfig } from "./index.js";

describe("eventos y push de la app", () => {
  it("valores por omisión", () => {
    expect(readAppEventsConfig({})).toEqual({ pollMs: 1000 });
    expect(readAppPushConfig({})).toEqual({ pollMs: 2000 });
  });
  it("token de Expo y plantilla «¡Ya cayó!»", () => {
    expect(
      readAppPushConfig({
        EXPO_ACCESS_TOKEN: "expo-token-1234567890",
        KAPSO_TEMPLATE_YA_CAYO: "ya_cayo",
        APP_PUSH_POLL_MS: "5000",
      }),
    ).toEqual({
      pollMs: 5000,
      accessToken: "expo-token-1234567890",
      yaCayoTemplate: { name: "ya_cayo", language: "es_MX" },
    });
  });
  it("rechaza valores inválidos sin mostrarlos", () => {
    expect(() =>
      readAppPushConfig({ KAPSO_TEMPLATE_YA_CAYO: "Ya Cayó" }),
    ).toThrow("Revisa KAPSO_TEMPLATE_YA_CAYO");
    expect(() => readAppEventsConfig({ APP_EVENTS_POLL_MS: "10" })).toThrow();
  });
});
