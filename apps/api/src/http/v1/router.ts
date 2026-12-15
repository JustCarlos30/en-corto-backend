import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "../respond.js";
import type { Clock, Route } from "../types.js";
import { authenticate } from "./authenticate.js";
import { codeForStatus, V1Error } from "./errors.js";
import { send } from "./http.js";
import type {
  PanelCookieSessions,
  V1Caller,
  V1Context,
  V1Dependencies,
  V1Operation,
} from "./types.js";

const V1_PREFIX = "/v1";

type Compiled = { op: V1Operation; segments: string[] };

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

function compile(ops: readonly V1Operation[]): Compiled[] {
  const seen = new Set<string>();
  return ops.map((op) => {
    const key = `${op.method} ${op.path}`;
    if (seen.has(key)) throw new Error(`Operación v1 duplicada: ${key}`);
    seen.add(key);
    return { op, segments: op.path.split("/").slice(1) };
  });
}

/** Parámetros si la ruta coincide; los segmentos fijos ganan a `{param}`. */
function match(
  segments: string[],
  parts: string[],
): Record<string, string> | null {
  if (segments.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (const [i, segment] of segments.entries()) {
    const part = parts[i] ?? "";
    if (segment.startsWith("{")) {
      let value: string;
      try {
        value = decodeURIComponent(part);
      } catch {
        return null;
      }
      if (!value || value.length > 128) return null;
      params[segment.slice(1, -1)] = value;
    } else if (segment !== part) return null;
  }
  return params;
}

const literals = (c: Compiled) =>
  c.segments.filter((s) => !s.startsWith("{")).length;

function fail(res: ServerResponse, error: unknown) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const e =
    error instanceof V1Error
      ? error
      : error instanceof HttpError
        ? new V1Error(codeForStatus(error.status))
        : new V1Error("unavailable");
  for (const [name, value] of Object.entries(e.headers))
    res.setHeader(name, value);
  send({ res }, e.status, { error: { code: e.code, message: e.message } });
}

function cors(
  req: IncomingMessage,
  res: ServerResponse,
  allowed: readonly string[],
) {
  const origin = req.headers.origin;
  if (!origin || !allowed.includes(origin)) return;
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("vary", "Origin");
  res.setHeader("access-control-max-age", "600");
  res.setHeader(
    "access-control-allow-headers",
    "authorization, content-type, last-event-id",
  );
  res.setHeader(
    "access-control-allow-methods",
    "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  );
}

/**
 * Monta /v1. Cada operación declara su nivel de acceso; el router autentica
 * (cookie de sesión del dashboard o bearer de la app), exige mismo origen a la cookie en
 * métodos con efecto y traduce cualquier fallo a `{ error: { code, message } }`.
 */
export function v1Route(
  deps: V1Dependencies,
  operations: readonly V1Operation[],
  clock: Clock,
  cookie?: PanelCookieSessions,
): Route {
  const compiled = compile(operations).sort(
    (a, b) => literals(b) - literals(a),
  );
  return async (req, res, path) => {
    if (path !== V1_PREFIX && !path.startsWith(`${V1_PREFIX}/`)) return false;
    try {
      cors(req, res, deps.corsOrigins ?? []);
      if (req.method === "OPTIONS") {
        send({ res }, 204);
        return true;
      }
      const parts = path.slice(V1_PREFIX.length).split("/").slice(1);
      const candidates = compiled
        .map((c) => ({ c, params: match(c.segments, parts) }))
        .filter(
          (x): x is { c: Compiled; params: Record<string, string> } =>
            x.params !== null,
        );
      if (candidates.length === 0) throw new V1Error("not_found");
      const hit = candidates.find((x) => x.c.op.method === req.method);
      if (!hit)
        throw new V1Error("method_not_allowed", undefined, {
          allow: [...new Set(candidates.map((x) => x.c.op.method))].join(", "),
        });
      const { op } = hit.c;
      let caller: V1Caller | null = null;
      if (op.auth !== "public") {
        caller = await authenticate(req, deps, cookie, clock.date());
        if (!caller)
          throw new V1Error("unauthorized", undefined, {
            "www-authenticate": "Bearer",
          });
        if (
          caller.via === "cookie" &&
          !SAFE.has(req.method ?? "") &&
          !cookie?.sameOrigin(req)
        )
          throw new V1Error("forbidden");
        if (op.auth === "operator" && caller.kind !== "operator")
          throw new V1Error("signup_required");
      }
      const ctx: V1Context = {
        req,
        res,
        params: hit.params,
        query: new URL(req.url ?? "", "http://x").searchParams,
        caller,
        deps,
        clock,
      };
      // El nivel ya se comprobó arriba: el caller coincide con op.auth.
      await (op.handler as (c: V1Context) => Promise<void>)(ctx);
    } catch (error) {
      fail(res, error);
    }
    return true;
  };
}

/**
 * /v1 cuando API_V1=on pero sus colecciones no abrieron al arrancar: todo
 * responde 503 `unavailable` (con Retry-After) y el resto del api sigue.
 */
export function v1UnavailableRoute(): Route {
  return async (_req, res, path) => {
    if (path !== V1_PREFIX && !path.startsWith(`${V1_PREFIX}/`)) return false;
    fail(res, new V1Error("unavailable", undefined, { "retry-after": "60" }));
    return true;
  };
}
