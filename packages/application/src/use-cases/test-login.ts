// Entrar con correo y contraseña, solo para usuarios de prueba configurados
// (TEST_LOGIN_USERS, docs/api/DECISIONS.md D23). Entrar con Google sigue
// siendo la forma principal (D19). Aquí viven el formato del hash y la
// identidad; la sesión la abre `passwordLogin` (app-auth.ts).
//
// Hash: `scrypt$N$r$p$<sal base64>$<hash base64>` con `crypto.scrypt` de Node.
// La contraseña nunca se guarda ni se escribe en el log; el repo, el CI y la
// configuración solo ven el hash (scripts/test-login-hash.mjs lo genera).
import {
  createHash,
  randomBytes,
  type ScryptOptions,
  scrypt,
  timingSafeEqual,
} from "node:crypto";

/** Largo permitido de la contraseña (caracteres). */
export const TEST_PASSWORD_MIN = 8;
export const TEST_PASSWORD_MAX = 200;

/** Parámetros por omisión del hash: 32 MiB y ~100 ms por intento. */
export const TEST_SCRYPT_DEFAULTS = { N: 2 ** 15, r: 8, p: 1 } as const;

/** Tope de memoria de scrypt (128·N·r). */
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

export type ScryptHash = {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
};

const B64 = "[A-Za-z0-9+/]+={0,2}";
const FORMAT = new RegExp(
  `^scrypt\\$(\\d{1,7})\\$(\\d{1,2})\\$(\\d{1,2})\\$(${B64})\\$(${B64})$`,
);

/**
 * Lee `scrypt$N$r$p$sal$hash`. null si no tiene la forma o los parámetros
 * salen de los límites (N potencia de 2 entre 2^14 y 2^17, r 8–16, p 1–4,
 * sal de 16–64 bytes, hash de 32–64 bytes).
 */
export function parseScryptHash(value: unknown): ScryptHash | null {
  if (typeof value !== "string" || value.length > 400) return null;
  const m = FORMAT.exec(value);
  if (!m) return null;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const salt = Buffer.from(m[4] ?? "", "base64");
  const hash = Buffer.from(m[5] ?? "", "base64");
  const log2 = Math.log2(N);
  if (
    !Number.isInteger(log2) ||
    log2 < 14 ||
    log2 > 17 ||
    r < 8 ||
    r > 16 ||
    p < 1 ||
    p > 4 ||
    128 * N * r > SCRYPT_MAXMEM / 2 ||
    salt.length < 16 ||
    salt.length > 64 ||
    hash.length < 32 ||
    hash.length > 64
  )
    return null;
  return { N, r, p, salt, hash };
}

/** Contraseña con el largo permitido. */
export const validTestPassword = (value: unknown): value is string =>
  typeof value === "string" &&
  [...value].length >= TEST_PASSWORD_MIN &&
  [...value].length <= TEST_PASSWORD_MAX;

function derive(
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(
      password.normalize("NFC"),
      salt,
      keylen,
      { ...options, maxmem: SCRYPT_MAXMEM },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}

/** Hash nuevo de una contraseña (lo mismo que scripts/test-login-hash.mjs). */
export async function hashTestPassword(
  password: string,
  params: { N: number; r: number; p: number } = TEST_SCRYPT_DEFAULTS,
): Promise<string> {
  if (!validTestPassword(password)) throw new Error("Invalid password length");
  const salt = randomBytes(16);
  const key = await derive(password, salt, 32, params);
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/**
 * Compara en tiempo constante. Un hash mal formado nunca coincide (pero
 * igual corre un scrypt, para no responder más rápido).
 */
export async function verifyTestPassword(
  stored: string,
  password: string,
): Promise<boolean> {
  const parsed = parseScryptHash(stored);
  const target = parsed ?? {
    ...TEST_SCRYPT_DEFAULTS,
    salt: Buffer.alloc(16),
    hash: Buffer.alloc(32),
  };
  const key = await derive(password, target.salt, target.hash.length, {
    N: target.N,
    r: target.r,
    p: target.p,
  });
  return timingSafeEqual(key, target.hash) && parsed !== null;
}

/** Correo como se compara: sin espacios a los lados y en minúsculas. */
export const normalizeTestEmail = (email: string) => email.trim().toLowerCase();

/** Correo con forma razonable (ya normalizado). */
export const validTestEmail = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 254 &&
  /^[^\s@,]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(value);

/**
 * operatorId de la cuenta de un usuario de prueba. Otro espacio de nombres
 * que `googleAccountId` y `googleOperatorId`: nunca coincide con una cuenta de
 * Google ni con una operadora fija de BUSINESS_OPERATOR_EMAILS, aunque el
 * correo sea el mismo.
 */
export const passwordAccountId = (businessId: string, email: string) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        "encorto.password.account.v1",
        businessId,
        normalizeTestEmail(email),
      ]),
    )
    .digest("hex");

/**
 * Marca que guarda la cuenta a la que entra un usuario de prueba con `linkTo`
 * (D23). El login con Google de esa cuenta la escribe; el correo nunca se
 * guarda, solo este digest del correo del usuario de prueba.
 */
export const testLoginLinkDigest = (businessId: string, email: string) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        "encorto.test-login.link.v1",
        businessId,
        normalizeTestEmail(email),
      ]),
    )
    .digest("hex");

/** Nombre de la sesión en la lista de sesiones si el cliente no manda uno. */
export const TEST_LOGIN_SESSION_LABEL = "Usuario de prueba";
