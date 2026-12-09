import { expect, it } from "vitest";
import { readConnectionsConfig } from "./connections.js";

const base = {
  BUSINESS_ID: "consultorio",
  OAUTH_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com",
  OAUTH_GOOGLE_CLIENT_SECRET: "synthetic-client-secret",
};
// Formas sintéticas de base64 DER; el adaptador valida que sean X25519.
const publicKey = Buffer.alloc(44, 1).toString("base64");
const privateKey = Buffer.alloc(48, 2).toString("base64");

it("is off without a client id; the API gets only the public key", () => {
  expect(readConnectionsConfig({}, "api")).toBeUndefined();
  expect(
    readConnectionsConfig({ ...base, OAUTH_TOKEN_PUBLIC_KEY: publicKey }, "api")
      ?.keys,
  ).toEqual({ publicKey });
  // Una API con la llave privada podría descifrar: se rechaza al arrancar.
  expect(() =>
    readConnectionsConfig(
      {
        ...base,
        OAUTH_TOKEN_PUBLIC_KEY: publicKey,
        OAUTH_TOKEN_PRIVATE_KEY: privateKey,
      },
      "api",
    ),
  ).toThrow("solo va en el worker");
});

it("the worker requires both keys", () => {
  expect(() =>
    readConnectionsConfig(
      { ...base, OAUTH_TOKEN_PUBLIC_KEY: publicKey },
      "worker",
    ),
  ).toThrow("OAUTH_TOKEN_PRIVATE_KEY");
  expect(
    readConnectionsConfig(
      {
        ...base,
        OAUTH_TOKEN_PUBLIC_KEY: publicKey,
        OAUTH_TOKEN_PRIVATE_KEY: privateKey,
      },
      "worker",
    )?.keys,
  ).toEqual({ publicKey, privateKey });
});

it("rejects malformed settings", () => {
  for (const bad of [
    { OAUTH_GOOGLE_CLIENT_ID: "evil.example.com" },
    { OAUTH_GOOGLE_CLIENT_SECRET: "" },
    { BUSINESS_ID: "" },
    { OAUTH_TOKEN_PUBLIC_KEY: "" },
    { OAUTH_TOKEN_PUBLIC_KEY: "not base64 der!" },
  ])
    expect(() =>
      readConnectionsConfig(
        { ...base, OAUTH_TOKEN_PUBLIC_KEY: publicKey, ...bad },
        "api",
      ),
    ).toThrow();
});
