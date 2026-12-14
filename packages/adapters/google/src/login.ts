import type { GoogleLoginProvider } from "@encorto/application";
import { call, type Transport, text } from "./http.js";

// Entrar con Google (ADR 0020): OpenID Connect, code flow con PKCE S256,
// state y nonce, scopes "openid email". Reutiliza el cliente OAuth de
// Calendar con otro redirect ({origin}/login/callback).
//
// El id_token llega directo del token endpoint por TLS y autenticado con el
// client secret: según OIDC Core 3.1.3.7 la firma puede no verificarse. Aquí
// solo se decodifica; los claims los valida `googleIdentity` en la
// aplicación. El access token no se usa ni se guarda.

export const LOGIN_SCOPES = ["openid", "email"] as const;
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";

/** Payload de un JWT compacto (sin verificar la firma). */
export function jwtClaims(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (
    parts.length !== 3 ||
    token.length > 8192 ||
    !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))
  )
    throw new Error("Invalid id_token");
  const claims: unknown = JSON.parse(
    Buffer.from(parts[1] ?? "", "base64url").toString("utf8"),
  );
  if (!claims || typeof claims !== "object" || Array.isArray(claims))
    throw new Error("Invalid id_token");
  return claims as Record<string, unknown>;
}

export function createGoogleLogin(options: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  transport?: Transport;
}): GoogleLoginProvider {
  const transport = options.transport ?? fetch;
  return {
    clientId: options.clientId,
    authorizeUrl({ state, nonce, challenge }) {
      const url = new URL(AUTHORIZE);
      url.search = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        response_type: "code",
        scope: LOGIN_SCOPES.join(" "),
        prompt: "select_account",
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
      return url.toString();
    },
    async exchange(code, verifier) {
      const { status, body } = await call(transport, TOKEN, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          code_verifier: verifier,
          client_id: options.clientId,
          client_secret: options.clientSecret,
          redirect_uri: options.redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });
      const idToken = text(body, "id_token");
      if (status !== 200 || !idToken)
        throw new Error("Google login exchange failed");
      return jwtClaims(idToken);
    },
  };
}
