import { describe, expect, it } from "vitest";
import { readApiV1Config } from "./index.js";
import { readTestLoginUsers } from "./test-login.js";

// TEST_LOGIN_USERS (D23). Hashes sintéticos con la forma válida; ninguno es
// de una contraseña real.
const SALT = Buffer.alloc(16, 1).toString("base64");
const KEY = Buffer.alloc(32, 2).toString("base64");
const HASH = `scrypt$32768$8$1$${SALT}$${KEY}`;
const user = (email: string, hash = HASH) => ({ email, hash });
const env = (value: unknown) => ({
  TEST_LOGIN_USERS: typeof value === "string" ? value : JSON.stringify(value),
});

describe("TEST_LOGIN_USERS", () => {
  it("opcional: sin variable o vacía, ningún usuario", () => {
    expect(readTestLoginUsers({})).toEqual([]);
    expect(readTestLoginUsers({ TEST_LOGIN_USERS: "  " })).toEqual([]);
  });

  it("lee hasta 5 usuarios con correo en minúsculas y hash scrypt", () => {
    const users = [1, 2, 3, 4, 5].map((n) => user(`jurado${n}@example.com`));
    expect(readTestLoginUsers(env(users))).toEqual(users);
  });

  it("linkTo opcional: correo de Google en minúsculas", () => {
    const linked = {
      ...user("jurado@example.com"),
      linkTo: "duena@example.com",
    };
    expect(readTestLoginUsers(env([linked, user("otro@example.com")]))).toEqual(
      [linked, user("otro@example.com")],
    );
  });

  it("falla sin repetir el valor", () => {
    const bad: unknown[] = [
      "no es json",
      "{}",
      [1, 2, 3, 4, 5, 6].map((n) => user(`j${n}@example.com`)),
      [user("Jurado@example.com")],
      [user("jurado@example")],
      [user("jurado@example.com", "contraseña-en-claro")],
      [user("jurado@example.com", `bcrypt$32768$8$1$${SALT}$${KEY}`)],
      [user("jurado@example.com", `scrypt$1000$8$1$${SALT}$${KEY}`)],
      [user("jurado@example.com", `scrypt$131072$16$1$${SALT}$${KEY}`)],
      [user("jurado@example.com", `scrypt$32768$8$1$AAAA$${KEY}`)],
      [{ ...user("jurado@example.com"), password: "x" }],
      [user("jurado@example.com"), user("jurado@example.com")],
      [null],
      [{ ...user("jurado@example.com"), linkTo: "Duena@example.com" }],
      [{ ...user("jurado@example.com"), linkTo: "jurado@example.com" }],
      [{ ...user("jurado@example.com"), linkTo: 5 }],
    ];
    for (const value of bad) {
      const read = () => readTestLoginUsers(env(value));
      expect(read).toThrow("Revisa TEST_LOGIN_USERS");
      try {
        read();
      } catch (error) {
        expect((error as Error).message).toBe("Revisa TEST_LOGIN_USERS");
      }
    }
  });

  it("readApiV1Config la incluye solo si hay usuarios", () => {
    const base = { API_V1: "on", APP_OTP_SECRET: "s".repeat(32) };
    expect(readApiV1Config(base)).not.toHaveProperty("testLoginUsers");
    expect(
      readApiV1Config({ ...base, ...env([user("jurado@example.com")]) })
        ?.testLoginUsers,
    ).toEqual([user("jurado@example.com")]);
    expect(() => readApiV1Config({ ...base, ...env("[") })).toThrow(
      "TEST_LOGIN_USERS",
    );
  });
});
