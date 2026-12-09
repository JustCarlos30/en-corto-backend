import { MongoClient } from "mongodb";

export function createTemplateClient(uri: string, live: boolean): MongoClient {
  let client: MongoClient;
  try {
    // Construction uses the official driver's normalization (including SRV TLS)
    // without DNS resolution, file reads or a network connection.
    client = new MongoClient(uri, {
      // An uncertain write must never be replayed by this adapter.
      retryWrites: false,
      serverSelectionTimeoutMS: 2_000,
      connectTimeoutMS: 2_000,
      socketTimeoutMS: 2_000,
      timeoutMS: 2_000,
    });
  } catch {
    // Parse errors can include credentials or arbitrary URI option values.
    throw new Error("Invalid MongoDB configuration");
  }

  if (live) {
    const options = client.options;
    const credentials = options?.credentials;
    // MVP: DEFAULT negotiates SCRAM-SHA-256/SHA-1 in driver 6.12. Restrict
    // authentication to password-based SCRAM, rather than assuming external
    // mechanisms (X509, AWS, OIDC, etc.) are configured securely.
    if (
      !options ||
      options.tls !== true ||
      (options.rejectUnauthorized !== undefined &&
        options.rejectUnauthorized !== true) ||
      options.checkServerIdentity !== undefined ||
      options.tlsInsecure === true ||
      !credentials ||
      !["DEFAULT", "SCRAM-SHA-256", "SCRAM-SHA-1"].includes(
        credentials.mechanism,
      ) ||
      typeof credentials.username !== "string" ||
      credentials.username.length === 0 ||
      typeof credentials.password !== "string" ||
      credentials.password.length === 0
    ) {
      throw new Error(
        "Live MongoDB requires SCRAM username/password and TLS with CA and hostname verification",
      );
    }
  }
  return client;
}
