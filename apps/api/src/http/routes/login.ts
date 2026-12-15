import type { ServerResponse } from "node:http";
import {
  type GoogleLoginResult,
  validClientChallenge,
} from "@encorto/application";
import type {
  BusinessApiAccess,
  businessSessions,
} from "../../business-access.js";
import { readRawBody } from "../body.js";
import { clientIp, proxyFallbackWarning } from "../client-ip.js";
import { HttpError, reply } from "../respond.js";
import { throttledSignal } from "../throttle.js";
import type { ApiDependencies, Clock, Route } from "../types.js";

type Sessions = ReturnType<typeof businessSessions>;
type WebLogin = NonNullable<ApiDependencies["webLogin"]>;
type Signal = "web_login_limited" | "web_login_unavailable";

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
/** `{}` o `{ "return": "app" }`: nada más grande llega a parsearse. */
const START_BODY_LIMIT = 256;

/** Lo que el cliente muestra al volver de Google (`#login=…` o `?error=…`). */
const OUTCOME: Record<Exclude<GoogleLoginResult["kind"], "session">, string> = {
  // Sin operadora y sin alta abierta (o la operadora ya tiene otra cuenta).
  unlinked: "no-vinculada",
  unverified: "sin-verificar",
  rejected: "vencido",
  failed: "error",
  limit: "limite",
};

/** Únicos destinos del callback (D19): nunca una URL que mande el cliente. */
const DASHBOARD = "/app/";
const APP_LINK = "encorto://login";
/** Prefijo del valor de la cookie de vínculo cuando el viaje es de la app. */
const APP_BINDING = "app.";

/** Redirect final del callback para ese cliente. */
function destination(
  client: "dashboard" | "app",
  outcome: { code: string } | { error: string },
): string {
  if (client === "app")
    return "code" in outcome
      ? `${APP_LINK}?code=${outcome.code}`
      : `${APP_LINK}?error=${outcome.error}`;
  return "code" in outcome
    ? `${DASHBOARD}#login=ok&code=${outcome.code}`
    : `${DASHBOARD}#login=${outcome.error}`;
}

/** `?client=app&challenge=<S256>` exacto (GET /login/start de la app). */
function appStartQuery(url: string | undefined): string | undefined {
  const query = new URLSearchParams((url ?? "").split("?")[1] ?? "");
  const keys = [...query.keys()];
  const challenge = query.get("challenge");
  if (
    keys.length !== 2 ||
    query.getAll("client").length !== 1 ||
    query.get("client") !== "app" ||
    query.getAll("challenge").length !== 1 ||
    !validClientChallenge(challenge)
  )
    return undefined;
  return challenge;
}

/**
 * Cookie que ata la ida y vuelta con Google a este navegador. SameSite=Lax:
 * el regreso desde Google es una navegación de otro sitio y debe llevarla.
 */
function loginBinding(origin: string) {
  const secure = origin.startsWith("https:");
  const name = secure ? "__Host-encorto-login" : "encorto-login-preview";
  const cookie = (value: string, maxAge: number) =>
    `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  return { name, cookie };
}

/** Valores de una cookie en la cabecera `cookie` (puede repetirse). */
function cookieValues(header: string | undefined, name: string) {
  return (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
}

function redirect(
  res: ServerResponse,
  location: string,
  cookies: readonly string[],
) {
  res.writeHead(303, {
    location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": CSP,
    "set-cookie": [...cookies],
  });
  res.end();
}

/**
 * Cuerpo exacto `{}` o `{ return: "app" }`; cualquier otra forma es 400.
 * `return: "app"` lo manda el dashboard; se acepta pero ya no cambia nada: el
 * regreso siempre es /app/.
 */
async function startBody(raw: Buffer): Promise<true | undefined> {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const fields = body as Record<string, unknown>;
  for (const key of Object.keys(fields))
    if (key !== "return" || fields[key] !== "app") return undefined;
  return true;
}

// Entrar con Google (ADR 0020, D19): POST /login/start (dashboard), GET
// /login/start (app móvil, desde el navegador del sistema) y GET
// /login/callback. El regreso exige state + cookie de vínculo + PKCE + nonce y
// entrega un código de canje de un solo uso (60 s) para /v1/auth/google/exchange:
// `/app/#login=ok&code=…` o `encorto://login?code=…`. Nunca tokens en la URL.
export function loginRoute(
  business: BusinessApiAccess,
  login: WebLogin,
  sessions: Sessions,
  clock: Clock,
  /** Proxies de confianza delante del api (TRUST_PROXY_HOPS). */
  trustProxyHops = 0,
): Route {
  const signal = throttledSignal<Signal>();
  const proxyWarning = proxyFallbackWarning(trustProxyHops);
  const binding = loginBinding(business.origin);
  /** Tope por minuto; devuelve los segundos de espera o 0. */
  const limited = async (peer: string | undefined, at: Date) => {
    try {
      const retry = await business.reserveExchange(peer, at);
      if (!Number.isSafeInteger(retry) || retry < 0) throw new Error();
      if (retry > 0) signal("web_login_limited", at);
      return retry;
    } catch {
      signal("web_login_unavailable", at);
      throw new HttpError(503);
    }
  };
  return async (req, res, path) => {
    if (req.method === "POST" && path === "/login/start") {
      // El origen se comprueba antes de leer cualquier cuerpo.
      if (!sessions.sameOrigin(req)) throw new HttpError(403);
      const body = await startBody(await readRawBody(req, START_BODY_LIMIT));
      if (!body) throw new HttpError(400);
      const at = clock.date();
      const retry = await limited(
        clientIp(req, trustProxyHops, proxyWarning),
        at,
      );
      if (retry > 0) {
        res.setHeader("retry-after", String(retry));
        reply(res, 429, { error: "Request rejected" });
        return true;
      }
      const started = await login.start(at);
      res.setHeader("set-cookie", binding.cookie(started.binding, 600));
      reply(res, 200, { url: started.url });
      return true;
    }
    if (req.method === "GET" && path === "/login/start") {
      // La app abre esta URL en el navegador del sistema: no hay Origin que
      // comprobar. Solo crea la solicitud (con el reto de la app), pone la
      // cookie de vínculo y manda a Google; mismo tope que el POST.
      const challenge = appStartQuery(req.url);
      if (!challenge) throw new HttpError(400);
      const at = clock.date();
      const retry = await limited(
        clientIp(req, trustProxyHops, proxyWarning),
        at,
      );
      if (retry > 0) {
        redirect(res, destination("app", { error: OUTCOME.limit }), []);
        return true;
      }
      const started = await login.start(at, { client: "app", challenge });
      redirect(res, started.url, [
        binding.cookie(`${APP_BINDING}${started.binding}`, 600),
      ]);
      return true;
    }
    if (req.method === "GET" && path === "/login/callback") {
      // Siempre se borra el vínculo. El destino es /app/ o encorto://login,
      // nunca una URL arbitraria.
      const clear = [binding.cookie("", 0)];
      const bound = cookieValues(req.headers.cookie, binding.name);
      const raw = bound.length === 1 ? (bound[0] ?? "") : "";
      // Pista de la cookie para los rechazos antes de leer la solicitud.
      const hint = raw.startsWith(APP_BINDING) ? "app" : "dashboard";
      const cookieBinding =
        hint === "app" ? raw.slice(APP_BINDING.length) : raw;
      const at = clock.date();
      if (
        (await limited(clientIp(req, trustProxyHops, proxyWarning), at)) > 0
      ) {
        redirect(res, destination(hint, { error: OUTCOME.limit }), clear);
        return true;
      }
      const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const state = query.get("state") ?? "";
      const code = query.get("code") ?? "";
      let result: GoogleLoginResult;
      try {
        result =
          cookieBinding && code && state && !query.has("error")
            ? await login.complete(state, cookieBinding, code, at)
            : { kind: query.has("error") ? "failed" : "rejected" };
      } catch {
        // State, PKCE y código de Google ya se consumieron: vuelve con error.
        signal("web_login_unavailable", at);
        result = { kind: "failed" };
      }
      const client = result.client ?? hint;
      if (result.kind !== "session") {
        redirect(
          res,
          destination(client, { error: OUTCOME[result.kind] }),
          clear,
        );
        return true;
      }
      // Compatibilidad con el dashboard ya desplegado: una operadora que entra
      // desde /app/ también recibe la cookie de sesión de siempre. Si no se
      // puede abrir, el código de canje basta.
      let session: string | null = null;
      if (client === "dashboard" && result.scope === "operator")
        session = await sessions
          .open(result.operatorId, clock.date(), result.identity)
          .catch(() => null);
      redirect(
        res,
        destination(client, { code: result.code }),
        session ? [session, ...clear] : clear,
      );
      return true;
    }
    return false;
  };
}
