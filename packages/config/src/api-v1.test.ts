import { describe, expect, it } from "vitest";
import {
  readApiV1,
  readApiV1Config,
  readTrustProxyHops,
  readWorkerV1Config,
} from "./index.js";

const SECRET = "s".repeat(32);

describe("API_V1 y sus variables", () => {
  it("apagada por omisión: no lee nada más", () => {
    expect(readApiV1({})).toBe(false);
    expect(readApiV1Config({ APP_OTP_SECRET: "corto" })).toBeUndefined();
    expect(readWorkerV1Config({})).toBeUndefined();
    expect(() => readApiV1({ API_V1: "si" })).toThrow("API_V1");
  });

  it("api: exige APP_OTP_SECRET de 32+ bytes y valida el resto", () => {
    expect(() => readApiV1Config({ API_V1: "on" })).toThrow("APP_OTP_SECRET");
    expect(() =>
      readApiV1Config({ API_V1: "on", APP_OTP_SECRET: "x".repeat(31) }),
    ).toThrow("APP_OTP_SECRET");
    expect(
      readApiV1Config({
        API_V1: "on",
        APP_OTP_SECRET: SECRET,
        API_CORS_ORIGINS: "https://app.encorto.mx, http://localhost:5173",
        KAPSO_TEMPLATE_OTP: "codigo_app",
        APP_EVENTS_POLL_MS: "500",
      }),
    ).toEqual({
      otpSecret: SECRET,
      corsOrigins: ["https://app.encorto.mx", "http://localhost:5173"],
      canSendOtp: true,
      eventsPollMs: 500,
    });
    for (const [key, value] of [
      ["API_CORS_ORIGINS", "http://app.encorto.mx"],
      ["API_CORS_ORIGINS", "https://app.encorto.mx/panel"],
      ["API_CORS_ORIGINS", "*"],
      ["APP_RATE_SECRET", "corto"],
      ["KAPSO_TEMPLATE_OTP", "Código OTP"],
      ["APP_EVENTS_POLL_MS", "10"],
    ] as const)
      expect(() =>
        readApiV1Config({ API_V1: "on", APP_OTP_SECRET: SECRET, [key]: value }),
      ).toThrow(key);
  });

  it("worker: código, push y «¡Ya cayó!»", () => {
    expect(
      readWorkerV1Config({
        API_V1: "on",
        APP_OTP_SECRET: SECRET,
        KAPSO_TEMPLATE_OTP: "codigo_app",
        KAPSO_TEMPLATE_YA_CAYO: "ya_cayo",
        APP_PUSH_POLL_MS: "3000",
      }),
    ).toEqual({
      otpSecret: SECRET,
      otpTemplate: { name: "codigo_app", language: "es_MX" },
      push: {
        pollMs: 3000,
        yaCayoTemplate: { name: "ya_cayo", language: "es_MX" },
      },
    });
    expect(() =>
      readWorkerV1Config({
        API_V1: "on",
        APP_OTP_SECRET: SECRET,
        EXPO_ACCESS_TOKEN: "x y",
      }),
    ).toThrow("EXPO_ACCESS_TOKEN");
  });

  it("TRUST_PROXY_HOPS: 0 por omisión, de 0 a 5", () => {
    expect(readTrustProxyHops({})).toBe(0);
    expect(readTrustProxyHops({ TRUST_PROXY_HOPS: "1" })).toBe(1);
    expect(() => readTrustProxyHops({ TRUST_PROXY_HOPS: "-1" })).toThrow(
      "TRUST_PROXY_HOPS",
    );
    expect(() => readTrustProxyHops({ TRUST_PROXY_HOPS: "9" })).toThrow(
      "TRUST_PROXY_HOPS",
    );
  });
});
