import { MongoClient } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectTemplateStore } from "./index.js";
import { createTemplateClient } from "./live-mongo.js";

// These tests use MongoDB 6.12's REAL constructor/parser. No mocked metadata,
// DNS, certificates, accounts or servers are needed for configuration checks.
const base = "mongodb://fixture:fixture-password@db.example.invalid/test";
const srv = "mongodb+srv://fixture:fixture-password@db.example.invalid/test";

afterEach(() => vi.restoreAllMocks());

describe("live MongoDB configuration (official driver, no network)", () => {
  it.each([
    `${base}?tls=true`,
    `${base}?ssl=true`,
    `${base}?TLS=true&authMechanism=SCRAM-SHA-256&authSource=admin`,
    `${base}?tls=true&authMechanism=SCRAM-SHA-1`,
    `${base}?tls=true&authMechanism=DEFAULT`,
    `${base}?tls=true&tlsAllowInvalidCertificates=false`,
    `${base}?tls=true&tlsAllowInvalidHostnames=false`,
    `${base}?tls=true&tlsInsecure=false`,
    `${base}?tls=true&tlsCAFile=/nonexistent/fixture-ca.pem`,
    "mongodb://fixture:p%40ss%3Aword@db.example.invalid/test?tls=true",
    srv,
    `${srv}?tls=true`,
  ])("accepts verified TLS + SCRAM configuration %#", (uri) => {
    const connect = vi.spyOn(MongoClient.prototype, "connect");
    const client = createTemplateClient(uri, true);
    expect(client).toBeInstanceOf(MongoClient);
    expect(client.options.tls).toBe(true);
    expect(client.options.credentials?.username).toBe("fixture");
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    base,
    `${base}?tls=false`,
    `${base}?ssl=false`,
    `${srv}?tls=false`,
    `${srv}?ssl=false`,
    "mongodb://db.example.invalid/test?tls=true",
    "mongodb://db.example.invalid/test?tls=true&authSource=admin",
    "mongodb://fixture@db.example.invalid/test?tls=true",
    "mongodb://fixture:@db.example.invalid/test?tls=true",
    "mongodb://:fixture-password@db.example.invalid/test?tls=true",
    "mongodb+srv://db.example.invalid/test",
    `${base}?tls=true&tlsAllowInvalidCertificates=true`,
    `${base}?tls=true&tlsAllowInvalidHostnames=true`,
    `${base}?tls=true&tlsInsecure=true`,
    `${srv}?tlsAllowInvalidCertificates=true`,
    `${srv}?tlsAllowInvalidHostnames=true`,
    `${srv}?tlsInsecure=true`,
    `${base}?tls=true&rejectUnauthorized=false`,
    `${base}?tls=true&checkServerIdentity=false`,
    `${base}?tls=true&tlsDisableCertificateRevocationCheck=true`,
    `${base}?tls=true&tlsDisableOCSPEndpointCheck=true`,
    `${base}?tls=true&authMechanism=PLAIN`,
    "mongodb://db.example.invalid/test?tls=true&authMechanism=MONGODB-X509",
    `${base}?tls=true&authMechanism=MONGODB-AWS`,
    `${base}?tls=true&authMechanism=MONGODB-OIDC`,
    `${base}?tls=true&tls=false`,
    `${base}?tls=true&ssl=false`,
    `${base}?tls=true&tlsAllowInvalidHostnames=true&TLSALLOWINVALIDHOSTNAMES=false`,
  ])(
    "rejects unsafe/unsupported configuration before connect %#",
    async (uri) => {
      // A regression must never attempt a real connection, even to a fake host.
      const connect = vi
        .spyOn(MongoClient.prototype, "connect")
        .mockRejectedValue(new Error("Unexpected connection attempt"));
      await expect(
        connectTemplateStore(uri, { businessId: "fixture", mode: "live" }),
      ).rejects.toThrow(
        /^(Live MongoDB requires|Invalid MongoDB configuration)/,
      );
      expect(connect).not.toHaveBeenCalled();
    },
  );

  it.each([
    `${base}?tls=fixture-password`,
    `${base}?fixture-password=true`,
    "mongodb://fixture:fixture-password%ZZ@db.example.invalid/test?tls=true",
    "fixture-password://fixture:fixture-password@db.example.invalid/test",
    base,
  ])(
    "sanitizes parse and policy errors, including stack/cause %#",
    async (uri) => {
      const connect = vi
        .spyOn(MongoClient.prototype, "connect")
        .mockRejectedValue(new Error("Unexpected connection attempt"));
      const error = await connectTemplateStore(uri, {
        businessId: "fixture",
        mode: "live",
      }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      const exposed = `${String(error)}\n${(error as Error).stack}\n${JSON.stringify(error)}`;
      expect(exposed).not.toContain("fixture-password");
      expect(exposed).not.toContain(uri);
      expect(error).not.toHaveProperty("cause");
      expect(connect).not.toHaveBeenCalled();
    },
  );

  it("leaves local/preview configuration unrestricted", () => {
    const client = createTemplateClient(
      "mongodb://localhost:27017/test",
      false,
    );
    expect(client.options.credentials).toBeUndefined();
    expect(client.options.tls).not.toBe(true);
    expect(() =>
      createTemplateClient(`${base}?tlsInsecure=true`, false),
    ).not.toThrow();
  });
});
