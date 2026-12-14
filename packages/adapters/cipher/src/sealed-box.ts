// Sealed box para refresh tokens (ADR 0015): X25519 + HKDF-SHA256 + AES-256-GCM.
//
// - Quien tiene solo la llave pública (la API) puede cifrar, no descifrar.
// - El AAD fija empresa + modo + proveedor: un ciphertext movido a otra
//   empresa no se descifra.
// - Sin llamadas a AWS: las llaves llegan como secretos de ECS.
import {
  type KeyObject,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import type { Sealed, TokenCipher } from "@encorto/application";

const INFO = Buffer.from("encorto.oauth.sealed-box.v1");
const SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const EPHEMERAL = 32;
const IV = 12;
const TAG = 16;

const raw = (key: KeyObject) =>
  key.export({ type: "spki", format: "der" }).subarray(SPKI_PREFIX.length);

function publicFrom(base64: string): KeyObject {
  const key = createPublicKey({
    key: Buffer.from(base64, "base64"),
    format: "der",
    type: "spki",
  });
  if (key.asymmetricKeyType !== "x25519")
    throw new Error("Public key must be X25519");
  return key;
}

function privateFrom(base64: string): KeyObject {
  const key = createPrivateKey({
    key: Buffer.from(base64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  if (key.asymmetricKeyType !== "x25519")
    throw new Error("Private key must be X25519");
  return key;
}

function derive(shared: Buffer, ephemeral: Buffer, recipient: Buffer) {
  return Buffer.from(
    hkdfSync("sha256", shared, Buffer.concat([ephemeral, recipient]), INFO, 32),
  );
}

/** Identificador corto de la llave pública; permite rotar sin ambigüedad. */
export const keyId = (publicKey: string) =>
  `x25519:${createHash("sha256")
    .update(raw(publicFrom(publicKey)))
    .digest("hex")
    .slice(0, 16)}`;

/**
 * Sin `privateKey`, `open` falla siempre: es el modo de la API.
 * Llaves en base64 DER (SPKI la pública, PKCS#8 la privada).
 */
export function createSealedBoxCipher(options: {
  publicKey: string;
  privateKey?: string;
}): TokenCipher {
  const recipient = publicFrom(options.publicKey);
  const recipientRaw = raw(recipient);
  const id = keyId(options.publicKey);
  const secret = options.privateKey
    ? privateFrom(options.privateKey)
    : undefined;
  if (secret && !raw(createPublicKey(secret)).equals(recipientRaw))
    throw new Error("Key pair mismatch");
  return {
    async seal(plaintext, aad): Promise<Sealed> {
      const pair = generateKeyPairSync("x25519");
      const ephemeral = raw(pair.publicKey);
      const key = derive(
        diffieHellman({ privateKey: pair.privateKey, publicKey: recipient }),
        ephemeral,
        recipientRaw,
      );
      const iv = randomBytes(IV);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(aad, "utf8"));
      const data = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
      ]);
      return {
        ciphertext: Buffer.concat([
          ephemeral,
          iv,
          cipher.getAuthTag(),
          data,
        ]).toString("base64"),
        key: id,
      };
    },
    async open(sealed, aad): Promise<string> {
      if (!secret) throw new Error("This process can only encrypt");
      if (sealed.key !== id) throw new Error("Unknown key");
      const box = Buffer.from(sealed.ciphertext, "base64");
      if (box.length <= EPHEMERAL + IV + TAG) throw new Error("Invalid box");
      const ephemeral = box.subarray(0, EPHEMERAL);
      const key = derive(
        diffieHellman({
          privateKey: secret,
          publicKey: createPublicKey({
            key: Buffer.concat([SPKI_PREFIX, ephemeral]),
            format: "der",
            type: "spki",
          }),
        }),
        ephemeral,
        recipientRaw,
      );
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        box.subarray(EPHEMERAL, EPHEMERAL + IV),
      );
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(box.subarray(EPHEMERAL + IV, EPHEMERAL + IV + TAG));
      return Buffer.concat([
        decipher.update(box.subarray(EPHEMERAL + IV + TAG)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}

/** Par nuevo en base64 DER, para `pnpm oauth:keys`. */
export function generateSealedBoxKeys() {
  const pair = generateKeyPairSync("x25519");
  return {
    publicKey: pair.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64"),
    privateKey: pair.privateKey
      .export({ type: "pkcs8", format: "der" })
      .toString("base64"),
  };
}
