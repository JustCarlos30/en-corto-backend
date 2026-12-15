import { createHash, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  type AccountStore,
  BUSINESS_SESSION_MS,
  type BusinessAuthStore,
  type OperatorChatStore,
  type OperatorMessage,
  type OperatorRegistry,
} from "@encorto/application";

export interface BusinessApiAccess {
  businessId: string;
  origin: string;
  store: BusinessAuthStore;
  /**
   * Tope por minuto (por cliente y por negocio) de los intentos de entrar a la
   * web: /login/start y /login/callback. 0 = permitido; si no, segundos.
   */
  reserveExchange: (peer: string | undefined, now: Date) => Promise<number>;
  /**
   * Operadoras fijas y cuentas activas (ADR 0017). Vale para el chat y para la
   * web: cada cuenta ve solo su consultorio (ADR 0020).
   */
  hasOperator: (operatorId: string) => boolean;
  chat: OperatorChatStore;
  chatPhone?: string;
  decodeOperator: (
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
    now: Date,
  ) => OperatorMessage | null;
  /**
   * OPERATOR_WHATSAPP: `pointer` deja el WhatsApp solo para pacientes (lo que
   * mande la operadora no se atiende y «Entrar» no abre sesión). Sin esto,
   * `full`.
   * @deprecated Deprecado: se retira al encender `pointer` (y `API_V1=on`) en producción; ver docs/deuda.md.
   */
  operatorWhatsApp?: "full" | "pointer";
  /** Prospectos y alta sola (ADR 0017); sin esto solo operan las fijas. */
  accounts?: { store: AccountStore; registry: OperatorRegistry };
  validDelivery?: (
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ) => boolean;
}

export const hashToken = (raw: string) =>
  createHash("sha256").update(raw).digest("hex");

export function createExchangeGate(
  store: BusinessAuthStore,
  secret: string,
  limits: { perPeer: number; perBusiness: number },
): BusinessApiAccess["reserveExchange"] {
  if (
    !secret ||
    typeof store.reserveExchange !== "function" ||
    !limits ||
    ![limits.perPeer, limits.perBusiness].every(
      (limit) => Number.isSafeInteger(limit) && limit > 0,
    )
  ) {
    throw new Error("Invalid business exchange gate configuration");
  }
  return (peer, now) => {
    const peerKey = createHmac("sha256", secret)
      .update(
        JSON.stringify([
          "yacayo.business.auth.exchange.peer.v1",
          Math.floor(now.getTime() / 60_000),
          peer || "unknown",
        ]),
      )
      .digest("hex");
    return store.reserveExchange(peerKey, now, limits);
  };
}

/**
 * `identityOwner` (ADR 0020): operadora que hoy tiene vinculada esa identidad
 * de Google, o null. Una sesión abierta con Google solo vale mientras su
 * identidad siga vinculada a la misma operadora: «Desvincular Google» o una
 * vinculación nueva la cierran en el siguiente uso.
 */
export function businessSessions(
  business: BusinessApiAccess,
  mode: string,
  identityOwner?: (sub: string) => Promise<string | null>,
) {
  if (typeof business.reserveExchange !== "function") {
    throw new Error("Business exchange gate required");
  }
  const origin = new URL(business.origin);
  const secure = origin.protocol === "https:";
  if (
    origin.origin !== business.origin ||
    origin.username ||
    origin.password ||
    (!secure &&
      !(
        mode === "preview" &&
        origin.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
      ))
  ) {
    throw new Error("Invalid business origin configuration");
  }
  const name = secure ? "__Host-yacayo-business" : "yacayo-business-preview";
  const cookie = (token: string, maxAge: number) =>
    `${name}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  const tokenFrom = (req: IncomingMessage) => {
    const matches = (req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${name}=`));
    if (matches.length !== 1) return null;
    const token = matches[0]?.slice(name.length + 1) ?? "";
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  };
  return {
    sameOrigin: (req: IncomingMessage) =>
      req.headers.origin === business.origin,
    /** Operadora de la sesión web; se revalida contra el registro en cada uso. */
    async operator(req: IncomingMessage, now: Date) {
      const token = tokenFrom(req);
      if (!token) return null;
      const session = await business.store.session(hashToken(token), now);
      if (!session || !business.hasOperator(session.operatorId)) return null;
      if (
        session.identity !== undefined &&
        (!identityOwner ||
          (await identityOwner(session.identity)) !== session.operatorId)
      )
        return null;
      return session.operatorId;
    },
    /**
     * Abre la sesión web de una operadora que ya probó quién es (Entrar con
     * Google, ADR 0020). Misma cookie y misma revocación que el resto; queda
     * atada a la identidad (`sub`) con la que entró.
     */
    async open(operatorId: string, now: Date, identity: string) {
      if (!business.hasOperator(operatorId) || !identity) return null;
      const raw = randomBytes(32).toString("base64url");
      const opened = await business.store.openSignupSession(
        operatorId,
        hashToken(raw),
        now,
        new Date(now.getTime() + BUSINESS_SESSION_MS),
        identity,
      );
      return opened
        ? cookie(raw, Math.floor(BUSINESS_SESSION_MS / 1000))
        : null;
    },
    async logout(req: IncomingMessage) {
      const token = tokenFrom(req);
      if (token) await business.store.revoke(hashToken(token));
      return cookie("", 0);
    },
  };
}
