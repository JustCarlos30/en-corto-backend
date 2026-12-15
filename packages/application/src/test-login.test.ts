import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountStore,
  googleAccountId,
  googleOperatorId,
  hashTestPassword,
  memoryAppSessions,
  parseScryptHash,
  passwordAccountId,
  passwordLogin,
  testLoginLinkDigest,
  verifyTestPassword,
} from "./index.js";

// Entrar con correo, solo usuarios de prueba (D23): formato del hash,
// identidad y alcance de la sesión.

const NOW = new Date("2026-12-15T18:00:00.000Z");
const PASSWORD = "contraseña-de-prueba";
const SCRIPT = fileURLToPath(
  new URL("../../../scripts/test-login-hash.mjs", import.meta.url),
);

describe("hash scrypt de usuarios de prueba", () => {
  it("genera scrypt$N$r$p$sal$hash y solo coincide con la misma contraseña", async () => {
    const hash = await hashTestPassword(PASSWORD);
    expect(hash).toMatch(
      /^scrypt\$32768\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/,
    );
    expect(parseScryptHash(hash)).toMatchObject({ N: 32768, r: 8, p: 1 });
    expect(await verifyTestPassword(hash, PASSWORD)).toBe(true);
    expect(await verifyTestPassword(hash, `${PASSWORD}x`)).toBe(false);
    // La sal cambia en cada hash.
    expect(await hashTestPassword(PASSWORD)).not.toBe(hash);
    await expect(hashTestPassword("corta")).rejects.toThrow();
  });

  it("rechaza hashes mal formados o con parámetros fuera de los límites", async () => {
    const good = await hashTestPassword(PASSWORD, { N: 2 ** 14, r: 8, p: 1 });
    const [, , , , salt, key] = good.split("$");
    const bad = [
      "",
      "plaintext",
      `bcrypt$16384$8$1$${salt}$${key}`,
      `scrypt$16383$8$1$${salt}$${key}`,
      `scrypt$8192$8$1$${salt}$${key}`,
      `scrypt$262144$8$1$${salt}$${key}`,
      `scrypt$131072$16$1$${salt}$${key}`,
      `scrypt$16384$4$1$${salt}$${key}`,
      `scrypt$16384$8$5$${salt}$${key}`,
      `scrypt$16384$8$1$${Buffer.alloc(8).toString("base64")}$${key}`,
      `scrypt$16384$8$1$${salt}$${Buffer.alloc(16).toString("base64")}`,
      `scrypt$16384$8$1$${salt}$${key}$extra`,
    ];
    for (const value of bad) {
      expect(parseScryptHash(value)).toBeNull();
      expect(await verifyTestPassword(value, PASSWORD)).toBe(false);
    }
  });

  it("el script imprime un hash que verifica (stdin), sin repetir la contraseña", () => {
    const out = spawnSync(process.execPath, [SCRIPT], {
      input: `${PASSWORD}\n`,
      encoding: "utf8",
    });
    expect(out.status).toBe(0);
    expect(out.stdout).not.toContain(PASSWORD);
    expect(out.stderr).not.toContain(PASSWORD);
    const hash = out.stdout.trim();
    expect(parseScryptHash(hash)).not.toBeNull();
    return verifyTestPassword(hash, PASSWORD).then((ok) =>
      expect(ok).toBe(true),
    );
  });

  it("el script rechaza una contraseña corta", () => {
    const out = spawnSync(process.execPath, [SCRIPT], {
      input: "corta",
      encoding: "utf8",
    });
    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
  });
});

describe("identidad del usuario de prueba", () => {
  it("otro espacio de nombres que Google: nunca es la fija ni una cuenta de Google", () => {
    const email = "jurado@example.com";
    const id = passwordAccountId("platform", email);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).toBe(passwordAccountId("platform", " JURADO@example.com "));
    expect(id).not.toBe(googleOperatorId("platform", email));
    expect(id).not.toBe(googleAccountId("platform", email));
    expect(id).not.toBe(passwordAccountId("otro", email));
    expect(testLoginLinkDigest("platform", email)).not.toBe(id);
    expect(testLoginLinkDigest("platform", email)).toMatch(/^[0-9a-f]{64}$/);
  });
});

function accountsDouble() {
  const rows = new Map<string, Account>();
  const touch = vi.fn<AccountStore["touch"]>(async (operatorId, phone) => {
    if (!rows.has(operatorId))
      rows.set(operatorId, {
        operatorId,
        phone,
        status: "prospecto",
        createdAt: NOW.toISOString(),
      });
    return "ok";
  });
  const accounts = {
    touch,
    async get(id: string) {
      return rows.get(id) ?? null;
    },
  } as unknown as AccountStore;
  return { accounts, rows, touch };
}

describe("passwordLogin", () => {
  const email = "jurado@example.com";
  const accountId = (e: string) => passwordAccountId("platform", e);

  async function setup() {
    const hash = await hashTestPassword(PASSWORD, { N: 2 ** 14, r: 8, p: 1 });
    const { accounts, rows, touch } = accountsDouble();
    const sessions = memoryAppSessions();
    const active = new Set<string>();
    const deps = {
      users: [{ email, hash }],
      accounts,
      sessions,
      accountId,
      resolve: async (id: string) => (active.has(id) ? { phone: "" } : null),
    };
    return { deps, rows, touch, sessions, active };
  }

  it("primera vez → prospecto sin teléfono y sesión signup; activa → operator", async () => {
    const s = await setup();
    const first = await passwordLogin(
      s.deps,
      { email: " Jurado@Example.com ", password: PASSWORD, label: "Chrome" },
      NOW,
    );
    expect(first).toMatchObject({ status: "ok", pair: { scope: "signup" } });
    const id = accountId(email);
    expect(s.touch).toHaveBeenCalledWith(id, "", NOW);
    expect(s.sessions.rows[0]).toMatchObject({
      operatorId: id,
      phone: "",
      scope: "signup",
      label: "Chrome",
    });
    s.active.add(id);
    const again = await passwordLogin(
      s.deps,
      { email, password: PASSWORD },
      NOW,
    );
    expect(again).toMatchObject({ status: "ok", pair: { scope: "operator" } });
    expect(s.touch).toHaveBeenCalledTimes(1);
  });

  it("correo desconocido o contraseña equivocada: invalid, sin tocar cuentas ni sesiones", async () => {
    const s = await setup();
    for (const input of [
      { email: "otra@example.com", password: PASSWORD },
      { email, password: `${PASSWORD}!` },
    ])
      expect(await passwordLogin(s.deps, input, NOW)).toEqual({
        status: "invalid",
      });
    expect(s.touch).not.toHaveBeenCalled();
    expect(s.sessions.rows).toHaveLength(0);
  });

  it("tope diario del alta → limit, sin sesión", async () => {
    const s = await setup();
    s.touch.mockResolvedValueOnce("limit");
    expect(
      await passwordLogin(s.deps, { email, password: PASSWORD }, NOW),
    ).toEqual({ status: "limit" });
    expect(s.sessions.rows).toHaveLength(0);
  });

  it("sin deviceLabel, la sesión dice «Usuario de prueba» y guarda via: password", async () => {
    const s = await setup();
    await passwordLogin(s.deps, { email, password: PASSWORD }, NOW);
    expect(s.sessions.rows[0]).toMatchObject({
      label: "Usuario de prueba",
      via: "password",
    });
  });

  it("enlazado (linkTo): entra como operator a la cuenta de la dueña, sin crear la suya; sin cuenta lista → not_ready", async () => {
    const s = await setup();
    const owner = "cuenta-de-la-duena";
    const users = [{ ...s.deps.users[0], linkTo: "duena@example.com" }] as {
      email: string;
      hash: string;
      linkTo: string;
    }[];
    let target: string | null = null;
    const deps = {
      ...s.deps,
      users,
      linked: vi.fn(async () => target),
      resolve: async (id: string) => (id === owner ? { phone: "" } : null),
    };
    expect(
      await passwordLogin(deps, { email, password: PASSWORD }, NOW),
    ).toEqual({ status: "not_ready" });
    // Marcada pero sin consultorio (alta sin terminar): tampoco.
    target = "otra";
    expect(
      await passwordLogin(deps, { email, password: PASSWORD }, NOW),
    ).toEqual({ status: "not_ready" });
    target = owner;
    expect(
      await passwordLogin(deps, { email, password: PASSWORD }, NOW),
    ).toMatchObject({ status: "ok", pair: { scope: "operator" } });
    expect(s.sessions.rows).toHaveLength(1);
    expect(s.sessions.rows[0]).toMatchObject({
      operatorId: owner,
      scope: "operator",
      via: "password",
      label: "Usuario de prueba",
    });
    expect(s.touch).not.toHaveBeenCalled();
    // Contraseña equivocada: invalid antes de mirar el enlace.
    deps.linked.mockClear();
    expect(
      await passwordLogin(deps, { email, password: "otra-cosa-123" }, NOW),
    ).toEqual({ status: "invalid" });
    expect(deps.linked).not.toHaveBeenCalled();
  });

  it("cuenta activa que no resuelve consultorio: invalid", async () => {
    const s = await setup();
    s.rows.set(accountId(email), {
      operatorId: accountId(email),
      phone: "",
      status: "activa",
      createdAt: NOW.toISOString(),
    });
    expect(
      await passwordLogin(s.deps, { email, password: PASSWORD }, NOW),
    ).toEqual({ status: "invalid" });
  });
});
