#!/usr/bin/env node
// Genera el par X25519 del sealed box de refresh tokens OAuth (ADR 0015).
// La pública va en OAUTH_TOKEN_PUBLIC_KEY (API y worker, o var.oauth en
// Terraform); la privada solo en el worker (secreto worker-oauth-token-key).
// No guardes la salida en archivos del repositorio.
import { generateKeyPairSync } from "node:crypto";

const pair = generateKeyPairSync("x25519");
const publicKey = pair.publicKey
  .export({ type: "spki", format: "der" })
  .toString("base64");
const privateKey = pair.privateKey
  .export({ type: "pkcs8", format: "der" })
  .toString("base64");
process.stdout.write(
  `OAUTH_TOKEN_PUBLIC_KEY=${publicKey}\nOAUTH_TOKEN_PRIVATE_KEY=${privateKey}\n`,
);
