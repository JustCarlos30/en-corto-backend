import type { Env } from "./env.js";

// TEST_LOGIN_USERS (docs/api/DECISIONS.md D23): usuarios de prueba que entran
// con correo y contraseña, además de Entrar con Google. JSON con a lo más 5
// `{ "email": "<minúsculas>", "hash": "scrypt$N$r$p$<sal>$<hash>",
// "linkTo"?: "<correo de Google en minúsculas>" }`; nunca
// contraseñas en claro (scripts/test-login-hash.mjs genera el hash). El error
// nunca repite el valor: solo nombra la variable.

export type TestLoginUserConfig = {
  email: string;
  hash: string;
  /** Correo verificado de Google de la cuenta a la que entra (D23). */
  linkTo?: string;
};

const MAX_USERS = 5;
const EMAIL = /^[^\s@,A-Z]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const B64 = "[A-Za-z0-9+/]+={0,2}";
const HASH = new RegExp(
  `^scrypt\\$(\\d{1,7})\\$(\\d{1,2})\\$(\\d{1,2})\\$(${B64})\\$(${B64})$`,
);

/** Mismos límites que `parseScryptHash` en @encorto/application. */
function validHash(value: string): boolean {
  const m = value.length <= 400 ? HASH.exec(value) : null;
  if (!m) return false;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const log2 = Math.log2(N);
  const salt = Buffer.from(m[4] ?? "", "base64").length;
  const hash = Buffer.from(m[5] ?? "", "base64").length;
  return (
    Number.isInteger(log2) &&
    log2 >= 14 &&
    log2 <= 17 &&
    r >= 8 &&
    r <= 16 &&
    p >= 1 &&
    p <= 4 &&
    128 * N * r <= 128 * 1024 * 1024 &&
    salt >= 16 &&
    salt <= 64 &&
    hash >= 32 &&
    hash <= 64
  );
}

/** Usuarios de prueba; [] si la variable falta o está vacía. */
export function readTestLoginUsers(env: Env): TestLoginUserConfig[] {
  const raw = env.TEST_LOGIN_USERS?.trim();
  if (!raw) return [];
  const fail = () => new Error("Revisa TEST_LOGIN_USERS");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw fail();
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_USERS) throw fail();
  const users = parsed.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw fail();
    const { email, hash, linkTo, ...rest } = entry as Record<string, unknown>;
    if (
      Object.keys(rest).length > 0 ||
      (linkTo !== undefined &&
        (typeof linkTo !== "string" ||
          linkTo.length > 254 ||
          !EMAIL.test(linkTo) ||
          linkTo === email)) ||
      typeof email !== "string" ||
      typeof hash !== "string" ||
      email.length > 254 ||
      !EMAIL.test(email) ||
      !validHash(hash)
    )
      throw fail();
    return { email, hash, ...(typeof linkTo === "string" ? { linkTo } : {}) };
  });
  if (new Set(users.map((u) => u.email)).size !== users.length) throw fail();
  return users;
}
