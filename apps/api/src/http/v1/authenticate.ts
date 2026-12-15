import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { validAppToken } from "@encorto/application";
import type {
  OperatorCaller,
  PanelCookieSessions,
  V1Caller,
  V1Dependencies,
} from "./types.js";

/** Digest con el que se guardan los tokens de la app (nunca en claro). */
export const hashAppToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** Token de `Authorization: Bearer …`; undefined sin cabecera, null si mal formado. */
function bearerToken(req: IncomingMessage): string | null | undefined {
  const header = req.headers.authorization;
  if (header === undefined) return undefined;
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(header);
  return match?.[1] && validAppToken(match[1]) ? match[1] : null;
}

/**
 * Quién llama. Con `Authorization` solo cuenta el bearer de la app (un bearer
 * malo no cae a la cookie); sin él, la cookie de sesión del dashboard si está montado.
 * En ambos casos la operadora se revalida contra el registro en cada uso.
 */
export async function authenticate(
  req: IncomingMessage,
  deps: Pick<V1Dependencies, "appSessions" | "operators">,
  cookie: PanelCookieSessions | undefined,
  now: Date,
): Promise<V1Caller | null> {
  const token = bearerToken(req);
  if (token === null) return null;
  if (token !== undefined) {
    const session = await deps.appSessions.access(hashAppToken(token), now);
    if (!session) return null;
    if (session.scope === "signup")
      return {
        kind: "signup",
        operatorId: session.operatorId,
        phone: session.phone,
        via: "bearer",
        sessionId: session.id,
      };
    const found = await deps.operators.resolve(session.operatorId);
    if (!found || found.phone !== session.phone) return null;
    return {
      kind: "operator",
      operatorId: session.operatorId,
      businessId: found.businessId,
      role: "operator",
      phone: found.phone,
      via: "bearer",
      sessionId: session.id,
    };
  }
  if (!cookie) return null;
  const operatorId = await cookie.operator(req, now);
  if (!operatorId) return null;
  const found = await deps.operators.resolve(operatorId);
  if (!found) return null;
  return {
    kind: "operator",
    operatorId,
    businessId: found.businessId,
    role: "operator",
    phone: found.phone,
    via: "cookie",
  };
}

/** Solo operadoras con cuenta activa (cookie de sesión del dashboard o bearer `operator`). */
export async function authenticateOperator(
  req: IncomingMessage,
  deps: Pick<V1Dependencies, "appSessions" | "operators">,
  cookie: PanelCookieSessions | undefined,
  now: Date,
): Promise<OperatorCaller | null> {
  const caller = await authenticate(req, deps, cookie, now);
  return caller?.kind === "operator" ? caller : null;
}
