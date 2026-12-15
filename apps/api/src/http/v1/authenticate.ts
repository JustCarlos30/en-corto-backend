import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { validAppToken } from "@encorto/application";
import type { OperatorCaller, V1Caller, V1Dependencies } from "./types.js";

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
 * Quién llama: solo el bearer de la app o del dashboard (D19; ya no hay
 * cookie de sesión web). La operadora se revalida contra el registro en cada
 * uso.
 */
export async function authenticate(
  req: IncomingMessage,
  deps: Pick<V1Dependencies, "appSessions" | "operators">,
  now: Date,
): Promise<V1Caller | null> {
  const token = bearerToken(req);
  if (!token) return null;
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

/** Solo operadoras con cuenta activa (bearer `operator`). */
export async function authenticateOperator(
  req: IncomingMessage,
  deps: Pick<V1Dependencies, "appSessions" | "operators">,
  now: Date,
): Promise<OperatorCaller | null> {
  const caller = await authenticate(req, deps, now);
  return caller?.kind === "operator" ? caller : null;
}
