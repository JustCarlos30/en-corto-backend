import { createHash, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  type AccountStore,
  BUSINESS_SESSION_MS,
  type BusinessAuthStore,
  type OperatorChatStore,
  type OperatorMessage,
  type OperatorRegistry,
} from "@yacayo/application";

export interface BusinessApiAccess {
  businessId: string;
  origin: string;
  store: BusinessAuthStore;
  reserveExchange: (peer: string | undefined, now: Date) => Promise<number>;
  /** Chat: operadoras fijas y cuentas activas. */
  hasOperator: (operatorId: string) => boolean;
  /**
   * Web (panel y acceso): solo quien opera el consultorio de la plataforma. Las
   * cuentas nuevas tienen su propio consultorio y no deben ver este (ADR 0017).
   */
  hasWebOperator?: (operatorId: string) => boolean;
  chat: OperatorChatStore;
  chatPhone?: string;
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

export function businessSessions(business: BusinessApiAccess, mode: string) {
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
  const webOperator = business.hasWebOperator ?? business.hasOperator;
  return {
    sameOrigin: (req: IncomingMessage) =>
      req.headers.origin === business.origin,
    async operator(req: IncomingMessage, now: Date) {
      const token = tokenFrom(req);
      if (!token) return null;
      const session = await business.store.session(hashToken(token), now);
      return session && webOperator(session.operatorId)
        ? session.operatorId
        : null;
    },
    async exchange(token: string, now: Date) {
      const raw = randomBytes(32).toString("base64url");
      const hash = hashToken(raw);
      const session = await business.store.exchangeLink(
        hashToken(token),
        hash,
        now,
        new Date(now.getTime() + BUSINESS_SESSION_MS),
      );
      if (!session) return null;
      if (!webOperator(session.operatorId)) {
        await business.store.revoke(hash);
        return null;
      }
      return cookie(raw, Math.floor(BUSINESS_SESSION_MS / 1000));
    },
    async logout(req: IncomingMessage) {
      const token = tokenFrom(req);
      if (token) await business.store.revoke(hashToken(token));
      return cookie("", 0);
    },
  };
}
