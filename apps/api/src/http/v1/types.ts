import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppSessionStore } from "@encorto/application";
import type { Clock } from "../types.js";
import type { AgendaDeps } from "./routes/agenda.js";
import type { AuthDeps } from "./routes/auth.js";
import type { ChargesDeps } from "./routes/charges.js";
import type { ChatDeps } from "./routes/chat.js";
import type { ConnectionsDeps } from "./routes/connections.js";
import type { DevicesDeps } from "./routes/devices.js";
import type { EventsDeps } from "./routes/events.js";
import type { MeDeps } from "./routes/me.js";
import type { MemoryDeps } from "./routes/memory.js";
import type { NotificationsDeps } from "./routes/notifications.js";
import type { PatientsDeps } from "./routes/patients.js";
import type { PaymentsDeps } from "./routes/payments.js";
import type { PlansDeps } from "./routes/plans.js";
import type { SignupDeps } from "./routes/signup.js";
import type { SoulDeps } from "./routes/soul.js";

/** Operadora con cuenta activa: lo que reciben las rutas `auth: "operator"`. */
export type OperatorCaller = {
  kind: "operator";
  operatorId: string;
  /** Llave de aislamiento: todo store se abre con este businessId. */
  businessId: string;
  role: "operator";
  phone: string;
  via: "cookie" | "bearer";
  /** Sesión de la app; undefined con la cookie de sesión del dashboard. */
  sessionId?: string;
};

/** Teléfono verificado sin cuenta activa (alta en curso). Solo bearer. */
export type SignupCaller = {
  kind: "signup";
  operatorId: string;
  phone: string;
  via: "bearer";
  sessionId: string;
};

export type V1Caller = OperatorCaller | SignupCaller;

/**
 * - `public`: sin sesión (pedir/verificar código, renovar).
 * - `phone`: teléfono verificado, con o sin cuenta (alta, sesiones, salir).
 * - `operator`: cuenta activa; `ctx.caller.businessId` es el consultorio.
 */
export type V1AuthLevel = "public" | "phone" | "operator";

type CallerFor<A extends V1AuthLevel> = A extends "operator"
  ? OperatorCaller
  : A extends "phone"
    ? V1Caller
    : null;

export type V1Context<A extends V1AuthLevel = V1AuthLevel> = {
  req: IncomingMessage;
  res: ServerResponse;
  /** Parámetros de la ruta (`{id}` → `params.id`), ya decodificados. */
  params: Record<string, string>;
  query: URLSearchParams;
  caller: CallerFor<A>;
  deps: V1Dependencies;
  clock: Clock;
};

export type V1Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type V1Operation = {
  [A in V1AuthLevel]: {
    /** Igual que `operationId` en docs/api/openapi.yaml (lo exige contract.test.ts). */
    operationId: string;
    method: V1Method;
    /** Relativa a /v1, con `{param}` como en el OpenAPI. */
    path: string;
    auth: A;
    handler: (ctx: V1Context<A>) => Promise<void>;
  };
}[V1AuthLevel];

export const operation = <A extends V1AuthLevel>(
  op: Extract<V1Operation, { auth: A }>,
): V1Operation => op as V1Operation;

/** Sesión de la cookie de sesión del dashboard (businessSessions); opcional. */
export type PanelCookieSessions = {
  operator(req: IncomingMessage, now: Date): Promise<string | null>;
  sameOrigin(req: IncomingMessage): boolean;
};

/**
 * Dependencias de /v1. Núcleo obligatorio (autenticación) y un bloque
 * opcional por recurso, cuyo tipo vive en el archivo de su ruta: quien
 * implementa un recurso solo edita `routes/<recurso>.ts` y la composición.
 * Un recurso sin sus deps responde 501.
 */
export interface V1Dependencies {
  appSessions: AppSessionStore;
  /**
   * Operadora activa → su consultorio y teléfono, contra el registro (fijas y
   * cuentas, ADR 0017). null = sin acceso. Una operadora fija resuelve al
   * businessId de la plataforma.
   */
  operators: {
    resolve(
      operatorId: string,
    ): Promise<{ businessId: string; phone: string } | null>;
  };
  /** Orígenes del dashboard web con permiso CORS (API_CORS_ORIGINS). */
  corsOrigins?: readonly string[];
  /** Proxies de confianza delante del api (TRUST_PROXY_HOPS; 2 con CloudFront + ALB). */
  trustProxyHops?: number;
  /**
   * Tope por ventana (D3 de DECISIONS.md). 0 = permitido; si no, segundos de
   * espera. Sin esto no se limita (solo pruebas).
   */
  limiter?: (bucket: string, key: string, now: Date) => Promise<number>;
  auth?: AuthDeps;
  signup?: SignupDeps;
  me?: MeDeps;
  charges?: ChargesDeps;
  plans?: PlansDeps;
  chat?: ChatDeps;
  payments?: PaymentsDeps;
  patients?: PatientsDeps;
  agenda?: AgendaDeps;
  memory?: MemoryDeps;
  soul?: SoulDeps;
  connections?: ConnectionsDeps;
  events?: EventsDeps;
  devices?: DevicesDeps;
  notifications?: NotificationsDeps;
}
