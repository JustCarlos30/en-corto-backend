import type { OAuthProvider } from "@encorto/application";
import { type Transport, call, text } from "./http.js";

// OAuth de Google Calendar con PKCE S256 (ADR 0015). Los scopes son los que
// documenta el servidor MCP de Calendar (ADR 0018): leer y crear eventos, y
// la lista de calendarios para saber qué cuenta se conectó.

export const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
] as const;
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const REVOKE = "https://oauth2.googleapis.com/revoke";
const PRIMARY =
  "https://www.googleapis.com/calendar/v3/users/me/calendarList/primary";

export function createGoogleCalendarOAuth(options: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  transport?: Transport;
}): OAuthProvider {
  const transport = options.transport ?? fetch;
  const form = (values: Record<string, string>) => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values).toString(),
  });
  return {
    provider: "google-calendar",
    scopes: CALENDAR_SCOPES,
    authorizeUrl({ state, challenge }) {
      const url = new URL(AUTHORIZE);
      url.search = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        response_type: "code",
        scope: CALENDAR_SCOPES.join(" "),
        access_type: "offline",
        prompt: "consent",
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
      return url.toString();
    },
    async exchange(code, verifier) {
      const { status, body } = await call(
        transport,
        TOKEN,
        form({
          code,
          code_verifier: verifier,
          client_id: options.clientId,
          client_secret: options.clientSecret,
          redirect_uri: options.redirectUri,
          grant_type: "authorization_code",
        }),
      );
      const refreshToken = text(body, "refresh_token");
      const accessToken = text(body, "access_token");
      if (status !== 200 || !refreshToken || !accessToken)
        throw new Error("Google token exchange failed");
      return {
        refreshToken,
        accessToken,
        scopes: text(body, "scope").split(" ").filter(Boolean),
      };
    },
    async account(accessToken) {
      const { status, body } = await call(transport, `${PRIMARY}?fields=id`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      const id = text(body, "id");
      if (status !== 200 || !id) throw new Error("Google account unavailable");
      return id;
    },
    async refresh(refreshToken) {
      const { status, body } = await call(
        transport,
        TOKEN,
        form({
          refresh_token: refreshToken,
          client_id: options.clientId,
          client_secret: options.clientSecret,
          grant_type: "refresh_token",
        }),
      );
      if (status === 400 && text(body, "error") === "invalid_grant")
        return "invalid";
      const accessToken = text(body, "access_token");
      if (status !== 200 || !accessToken)
        throw new Error("Google refresh failed");
      const rotated = text(body, "refresh_token");
      return rotated ? { accessToken, refreshToken: rotated } : { accessToken };
    },
    async revoke(token) {
      const { status } = await call(transport, REVOKE, form({ token }));
      return status === 200;
    },
  };
}
