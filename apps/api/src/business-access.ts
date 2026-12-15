import { createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type {
  AccountStore,
  BusinessAuthStore,
  OperatorChatStore,
  OperatorMessage,
  OperatorRegistry,
} from "@encorto/application";

export interface BusinessApiAccess {
  businessId: string;
  origin: string;
  /**
   * Tope por minuto (por cliente y por negocio) de los intentos de entrar a la
   * web: /login/start y /login/callback. 0 = permitido; si no, segundos.
   */
  reserveExchange: (peer: string | undefined, now: Date) => Promise<number>;
  /**
   * Operadoras fijas y cuentas activas (ADR 0017): a quién le contesta el
   * aviso «la app está en…» (D16).
   */
  hasOperator: (operatorId: string) => boolean;
  chat: OperatorChatStore;
  decodeOperator: (
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
    now: Date,
  ) => OperatorMessage | null;
  /** Prospectos y alta sola (ADR 0017); sin esto solo operan las fijas. */
  accounts?: { store: AccountStore; registry: OperatorRegistry };
  validDelivery?: (
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ) => boolean;
}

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
 * Valida el origen público configurado (https; http solo en preview y en
 * localhost) y devuelve la comprobación de mismo origen que exige
 * `POST /login/start`. Ya no hay cookie de sesión web: la operadora entra a
 * `/v1` solo con bearer (D19).
 */
export function sameOriginGuard(origin: string, mode: string) {
  const url = new URL(origin);
  const secure = url.protocol === "https:";
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    (!secure &&
      !(
        mode === "preview" &&
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  ) {
    throw new Error("Invalid business origin configuration");
  }
  return (req: IncomingMessage) => req.headers.origin === origin;
}
