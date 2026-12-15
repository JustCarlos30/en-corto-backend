#!/usr/bin/env node
// Hash scrypt para un usuario de prueba de TEST_LOGIN_USERS (docs/api/DECISIONS.md D22).
//
//   node scripts/test-login-hash.mjs              # la pide dos veces sin mostrarla
//   printf '%s' "$CONTRASENA" | node scripts/test-login-hash.mjs   # o desde stdin
//
// Imprime solo `scrypt$N$r$p$<sal>$<hash>` en stdout. La contraseña no se guarda
// ni se imprime: no la pongas en el repo, el CI ni un chat; copia solo el hash.
// Mismo formato que `hashTestPassword` en packages/application (test-login.ts).
import { randomBytes, scrypt } from "node:crypto";

const N = 2 ** 15;
const r = 8;
const p = 1;
const MIN = 8;
const MAX = 200;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Lee una línea sin eco desde la terminal. */
function ask(prompt) {
  return new Promise((resolve) => {
    const input = process.stdin;
    process.stderr.write(prompt);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          input.setRawMode(false);
          input.pause();
          input.off("data", onData);
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          input.setRawMode(false);
          process.stderr.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b")
          value = [...value].slice(0, -1).join("");
        else value += ch;
      }
    };
    input.on("data", onData);
  });
}

async function readStdin() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  // Solo el salto de línea final de `echo` o de un archivo.
  return text.replace(/\r?\n$/, "");
}

async function main() {
  let password;
  if (process.stdin.isTTY) {
    password = await ask("Contraseña: ");
    const again = await ask("Otra vez: ");
    if (again !== password) fail("No coinciden.");
  } else {
    password = await readStdin();
  }
  const length = [...password].length;
  if (length < MIN || length > MAX)
    fail(`La contraseña debe tener entre ${MIN} y ${MAX} caracteres.`);
  const salt = randomBytes(16);
  const key = await new Promise((resolve, reject) =>
    scrypt(
      password.normalize("NFC"),
      salt,
      32,
      { N, r, p, maxmem: 256 * 1024 * 1024 },
      (error, derived) => (error ? reject(error) : resolve(derived)),
    ),
  );
  process.stdout.write(
    `scrypt$${N}$${r}$${p}$${salt.toString("base64")}$${key.toString("base64")}\n`,
  );
}

main().catch(() => fail("No se pudo generar el hash."));
