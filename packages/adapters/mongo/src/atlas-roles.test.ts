import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// Cada colección que abre el adaptador necesita permiso en el rol de Atlas
// (infra/aws/atlas/users.tf): sin CREATE_COLLECTION/CREATE_INDEX el servicio
// se cae al arrancar en producción, aunque todas las pruebas locales pasen.
const src = new URL(".", import.meta.url).pathname;
const users = readFileSync(
  new URL("../../../../infra/aws/atlas/users.tf", import.meta.url),
  "utf8",
);
// Solo existe en el laboratorio sin empresa (preview), nunca en Atlas.
const LAB_ONLY = new Set(["test_replies"]);

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : [];
  });

const used = new Set(
  files(src).flatMap((file) =>
    [
      ...readFileSync(file, "utf8").matchAll(
        /collection(?:<[^>]*>)?\(\s*"([a-z_]+)"/g,
      ),
    ].map((m) => m[1] ?? ""),
  ),
);

const granted = (service: "api" | "worker", action: string) => {
  const block = users.split(`    ${service} = {`)[1]?.split("    }")[0] ?? "";
  const list = new RegExp(`${action}\\s*=\\s*\\[([^\\]]*)\\]`).exec(block)?.[1];
  return new Set([...(list ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]));
};

it("every collection the adapter opens can be created and indexed by the worker", () => {
  expect(used.size).toBeGreaterThan(5);
  for (const action of ["CREATE_COLLECTION", "CREATE_INDEX"]) {
    const allowed = granted("worker", action);
    const missing = [...used].filter(
      (c) => !LAB_ONLY.has(c) && !allowed.has(c),
    );
    expect(missing, `${action} del worker`).toEqual([]);
  }
});

it("the patient inbox is writable by the API and claimable by the worker", () => {
  expect(granted("api", "INSERT").has("patient_inbox")).toBe(true);
  expect(granted("api", "CREATE_INDEX").has("patient_inbox")).toBe(true);
  expect(granted("worker", "FIND").has("patient_inbox")).toBe(true);
  expect(granted("worker", "UPDATE").has("patient_inbox")).toBe(true);
  // La API nunca escribe cobros: un webhook comprometido no puede acreditar.
  expect(granted("api", "UPDATE").has("payment_charges")).toBe(false);
});

it("the panel reads and forgets memory and starts OAuth, nothing more", () => {
  // Memoria: ver y olvidar (forget es un update que borra el contenido).
  expect(granted("api", "FIND").has("business_memory")).toBe(true);
  expect(granted("api", "UPDATE").has("business_memory")).toBe(true);
  expect(granted("api", "CREATE_INDEX").has("business_memory")).toBe(true);
  expect(granted("api", "INSERT").has("business_memory")).toBe(false);
  // Conectar desde la sesión web emite la solicitud de un uso.
  expect(granted("api", "INSERT").has("oauth_requests")).toBe(true);
  // Desconectar solo marca; el worker atiende la marca y revoca.
  expect(granted("api", "UPDATE").has("oauth_connections")).toBe(true);
  expect(granted("worker", "UPDATE").has("oauth_connections")).toBe(true);
  // El API no ve planes ni conversaciones del asistente.
  expect(granted("api", "FIND").has("assistant_plans")).toBe(false);
  expect(users).not.toMatch(/REMOVE/);
});

it("Google login: the API starts and proposes, the worker confirms, nobody deletes", () => {
  for (const action of ["FIND", "INSERT", "UPDATE"])
    for (const collection of ["web_login_requests", "web_identities"])
      expect(granted("api", action).has(collection), `${action} api`).toBe(
        true,
      );
  // El worker emite el enlace sin leerlo ni canjearlo.
  expect(granted("worker", "INSERT").has("web_login_requests")).toBe(true);
  expect(granted("worker", "FIND").has("web_login_requests")).toBe(false);
  expect(granted("worker", "UPDATE").has("web_login_requests")).toBe(false);
  // Confirma, rechaza o desvincula; nunca crea identidades.
  expect(granted("worker", "FIND").has("web_identities")).toBe(true);
  expect(granted("worker", "UPDATE").has("web_identities")).toBe(true);
  expect(granted("worker", "INSERT").has("web_identities")).toBe(false);
  for (const service of ["api", "worker"] as const)
    for (const action of ["CREATE_INDEX", "CREATE_COLLECTION"])
      for (const collection of ["web_login_requests", "web_identities"])
        expect(granted(service, action).has(collection)).toBe(true);
  expect(users).not.toMatch(/REMOVE/);
});
