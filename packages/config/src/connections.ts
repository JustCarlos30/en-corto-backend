import type { Env } from "./env.js";

// Conexiones OAuth (ADR 0015). Apagadas si falta OAUTH_GOOGLE_CLIENT_ID.
// El refresh token se cifra con un sealed box X25519: la API recibe solo la
// llave pública (cifra) y el worker también la privada (descifra).

const DER_BASE64 = /^[A-Za-z0-9+/]{40,200}={0,2}$/;

function key(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value || !DER_BASE64.test(value)) throw new Error(`Revisa ${name}`);
  return value;
}

export function readConnectionsConfig(env: Env, role: "api" | "worker") {
  const clientId = env.OAUTH_GOOGLE_CLIENT_ID?.trim();
  if (!clientId) return undefined;
  if (!env.BUSINESS_ID) throw new Error("Revisa BUSINESS_ID");
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId))
    throw new Error("Revisa OAUTH_GOOGLE_CLIENT_ID");
  const clientSecret = env.OAUTH_GOOGLE_CLIENT_SECRET?.trim();
  if (!clientSecret || !/^\S{10,200}$/.test(clientSecret))
    throw new Error("Revisa OAUTH_GOOGLE_CLIENT_SECRET");
  const publicKey = key(env, "OAUTH_TOKEN_PUBLIC_KEY");
  if (role === "api") {
    // La API nunca debe poder descifrar: rechaza configuraciones que se la den.
    if (env.OAUTH_TOKEN_PRIVATE_KEY)
      throw new Error("OAUTH_TOKEN_PRIVATE_KEY solo va en el worker");
    return { clientId, clientSecret, keys: { publicKey } } as const;
  }
  return {
    clientId,
    clientSecret,
    keys: { publicKey, privateKey: key(env, "OAUTH_TOKEN_PRIVATE_KEY") },
  } as const;
}
