import type { ServerResponse } from "node:http";
import type { GoogleLoginResult } from "@encorto/application";
import type {
  BusinessApiAccess,
  businessSessions,
} from "../../business-access.js";
import { linkPage, linkScript } from "../../login-page.js";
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
/** `{}`, `{ "token": "…43…" }` y/o `{ "return": "app" }`: nada más grande llega a parsearse. */
const START_BODY_LIMIT = 256;

/** Lo que el panel muestra al volver de Google (`/panel#login=…`). */
const OUTCOME: Record<Exclude<GoogleLoginResult["kind"], "session">, string> = {
  pending: "revisa-whatsapp",
  unlinked: "sin-vincular",
  taken: "ya-vinculada",
  unverified: "sin-verificar",
  rejected: "vencido",
  failed: "error",
};

/**
 * Cookie que ata la ida y vuelta con Google a este navegador. SameSite=Lax:
 * el regreso desde Google es una navegación de otro sitio y debe llevarla.
 */
export function loginBinding(origin: string) {
  const secure = origin.startsWith("https:");
  const name = secure ? "__Host-encorto-login" : "encorto-login-preview";
  const cookie = (value: string, maxAge: number) =>
    `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  return { name, cookie };
}

/**
 * Cookie que recuerda a dónde volver tras Google cuando el login empezó en el
 * dashboard (`/app/`). Solo vale `app`: el destino es fijo y no hay redirección
 * abierta. `__Host-` exige Path=/, así que se usa `__Secure-` con Path=/login
 * para que solo viaje al callback.
 */
export function loginReturn(origin: string) {
  const secure = origin.startsWith("https:");
  const name = secure
    ? "__Secure-encorto-login-return"
    : "encorto-login-return-preview";
  const cookie = (value: string, maxAge: number) =>
    `${name}=${value}; HttpOnly; SameSite=Lax; Path=/login; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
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
 * Cuerpo exacto `{}`, `{ token }`, `{ return: "app" }` o ambos; cualquier
 * otra forma es 400.
 */
async function startToken(
  raw: Buffer,
): Promise<{ token?: string; app?: true } | undefined> {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const fields = body as Record<string, unknown>;
  const result: { token?: string; app?: true } = {};
  for (const key of Object.keys(fields)) {
    const value = fields[key];
    if (
      key === "token" &&
      typeof value === "string" &&
      /^[A-Za-z0-9_-]{43}$/.test(value)
    )
      result.token = value;
    else if (key === "return" && value === "app") result.app = true;
    else return undefined;
  }
  return result;
}

// Entrar con Google (ADR 0020): GET /vincular(.js), POST /login/start y
// GET /login/callback. El regreso exige state + cookie de vínculo + PKCE +
// nonce; la sesión solo se abre si la identidad está vinculada y activa.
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
  const back = loginReturn(business.origin);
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
    if (
      req.method === "GET" &&
      (path === "/vincular" || path === "/vincular.js")
    ) {
      const html = path === "/vincular";
      res.writeHead(200, {
        "content-type": html
          ? "text/html; charset=utf-8"
          : "text/javascript; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy": CSP,
      });
      res.end(html ? linkPage : linkScript);
      return true;
    }
    if (req.method === "POST" && path === "/login/start") {
      // El origen se comprueba antes de leer cualquier cuerpo.
      if (!sessions.sameOrigin(req)) throw new HttpError(403);
      const body = await startToken(await readRawBody(req, START_BODY_LIMIT));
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
      const started = await login.start(body.token, at);
      if (!started) throw new HttpError(410);
      res.setHeader(
        "set-cookie",
        body.app
          ? [binding.cookie(started.binding, 600), back.cookie("app", 600)]
          : binding.cookie(started.binding, 600),
      );
      reply(res, 200, { url: started.url });
      return true;
    }
    if (req.method === "GET" && path === "/login/callback") {
      // Siempre se borran el vínculo y el destino de vuelta.
      const clear = [binding.cookie("", 0), back.cookie("", 0)];
      // Solo el valor fijo `app` cambia el destino: nunca una URL arbitraria.
      const home = cookieValues(req.headers.cookie, back.name).includes("app")
        ? "/app/"
        : "/panel";
      const fail = (outcome: string) => `${home}#login=${outcome}`;
      const at = clock.date();
      if (
        (await limited(clientIp(req, trustProxyHops, proxyWarning), at)) > 0
      ) {
        redirect(res, fail("limite"), clear);
        return true;
      }
      const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const bound = cookieValues(req.headers.cookie, binding.name);
      const state = query.get("state") ?? "";
      const code = query.get("code") ?? "";
      const result: GoogleLoginResult =
        bound.length === 1 && code && state && !query.has("error")
          ? await login.complete(state, bound[0] ?? "", code, at)
          : { kind: query.has("error") ? "failed" : "rejected" };
      if (result.kind !== "session") {
        // El código de la vinculación pendiente se muestra en su pantalla y
        // se repite en la confirmación de WhatsApp.
        const code =
          result.kind === "pending" && /^\d{4}$/.test(result.code)
            ? `&codigo=${result.code}`
            : "";
        redirect(res, `${fail(OUTCOME[result.kind])}${code}`, clear);
        return true;
      }
      // La operadora se revalida al abrir la sesión (fija o cuenta activa).
      // El state, el PKCE y el código ya se consumieron: si abrir la sesión
      // falla, vuelve al panel con un error en vez de un 500.
      let session: string | null;
      try {
        session = await sessions.open(
          result.operatorId,
          clock.date(),
          result.identity,
        );
      } catch {
        signal("web_login_unavailable", at);
        redirect(res, fail("error"), clear);
        return true;
      }
      redirect(
        res,
        session ? home : fail("sin-vincular"),
        session ? [session, ...clear] : clear,
      );
      return true;
    }
    return false;
  };
}
