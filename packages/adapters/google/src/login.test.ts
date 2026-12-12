import { describe, expect, it } from "vitest";
import { LOGIN_SCOPES, createGoogleLogin, jwtClaims } from "./index.js";

const jwt = (claims: unknown) =>
  [
    Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "firma",
  ].join(".");

function transport(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Response.json(body, { status });
  };
  return { fn, calls };
}

const options = {
  clientId: "id.apps.googleusercontent.com",
  clientSecret: "synthetic-secret",
  redirectUri: "https://empresa.example/login/callback",
};

describe("Entrar con Google (OpenID Connect)", () => {
  it("pide solo openid y email, con state, nonce y PKCE S256, sin acceso offline", () => {
    const google = createGoogleLogin(options);
    const url = new URL(
      google.authorizeUrl({ state: "s", nonce: "n", challenge: "c" }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: options.clientId,
      redirect_uri: options.redirectUri,
      response_type: "code",
      scope: "openid email",
      prompt: "select_account",
      state: "s",
      nonce: "n",
      code_challenge: "c",
      code_challenge_method: "S256",
    });
    expect(LOGIN_SCOPES).toEqual(["openid", "email"]);
    expect(google.clientId).toBe(options.clientId);
  });

  it("canjea el código con el secreto y PKCE y devuelve solo los claims del id_token", async () => {
    const claims = { sub: "123", email: "ana@gmail.com", nonce: "n" };
    const t = transport(200, {
      id_token: jwt(claims),
      access_token: "access-que-no-se-usa",
    });
    const google = createGoogleLogin({ ...options, transport: t.fn });
    expect(await google.exchange("code", "verifier")).toEqual(claims);
    expect(t.calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    expect(t.calls[0]?.init.redirect).toBe("error");
    const body = new URLSearchParams(String(t.calls[0]?.init.body));
    expect(Object.fromEntries(body)).toEqual({
      code: "code",
      code_verifier: "verifier",
      client_id: options.clientId,
      client_secret: options.clientSecret,
      redirect_uri: options.redirectUri,
      grant_type: "authorization_code",
    });
  });

  it("falla sin id_token, con error de Google o con un JWT mal formado", async () => {
    for (const [status, body] of [
      [400, { error: "invalid_grant" }],
      [200, { access_token: "a" }],
      [200, { id_token: "no.es-un-jwt" }],
      [200, { id_token: "a.b.c.d" }],
    ] as const) {
      const google = createGoogleLogin({
        ...options,
        transport: transport(status, body).fn,
      });
      await expect(google.exchange("code", "v")).rejects.toThrow();
    }
    expect(() =>
      jwtClaims(`a.${Buffer.from("[1]").toString("base64url")}.c`),
    ).toThrow("Invalid id_token");
  });
});
