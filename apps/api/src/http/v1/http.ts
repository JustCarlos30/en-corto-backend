// Utilidades para los handlers v1: JSON de entrada y salida, paginación y topes.
import { readRawBody } from "../body.js";
import { HttpError } from "../respond.js";
import { V1Error, codeForStatus } from "./errors.js";
import type { V1Context } from "./types.js";

export const V1_BODY_LIMIT = 16 * 1024;
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

export function send(
  ctx: Pick<V1Context, "res">,
  status: number,
  body?: unknown,
) {
  if (body === undefined) {
    ctx.res.writeHead(status, { "cache-control": "no-store" });
    ctx.res.end();
    return;
  }
  ctx.res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  ctx.res.end(JSON.stringify(body));
}

/** Objeto JSON del cuerpo; cualquier otra cosa es 400. */
export async function readJson(
  ctx: Pick<V1Context, "req">,
  limit = V1_BODY_LIMIT,
): Promise<Record<string, unknown>> {
  let raw: Buffer;
  try {
    raw = await readRawBody(ctx.req, limit);
  } catch (error) {
    if (error instanceof HttpError)
      throw new V1Error(codeForStatus(error.status));
    throw error;
  }
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new V1Error("bad_request", "JSON inválido.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new V1Error("bad_request");
  return body as Record<string, unknown>;
}

/** `?limit=` acotado a [1, MAX_PAGE]. */
export function pageLimit(query: URLSearchParams): number {
  const raw = query.get("limit");
  if (raw === null) return DEFAULT_PAGE;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_PAGE)
    throw new V1Error("bad_request", "limit inválido.");
  return n;
}

/** Respuesta paginada: `{ items, nextCursor }` (null = no hay más). */
export const page = <T>(items: T[], nextCursor: string | null) => ({
  items,
  nextCursor,
});

/** Aplica `deps.limiter`; lanza 429 con Retry-After si se pasó. */
export async function throttle(
  ctx: Pick<V1Context, "deps" | "clock">,
  bucket: string,
  key: string,
) {
  const wait = await (ctx.deps.limiter?.(bucket, key, ctx.clock.date()) ?? 0);
  if (wait > 0)
    throw new V1Error("rate_limited", undefined, {
      "retry-after": String(wait),
    });
}

/** Deps de un recurso o 501 si la composición aún no las da. */
export function need<T>(deps: T | undefined): T {
  if (!deps) throw new V1Error("not_implemented");
  return deps;
}
