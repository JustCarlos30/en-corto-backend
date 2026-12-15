import type { AppSession, AppSessionScope } from "@encorto/domain";

// Sesiones de la app por API v1 (docs/api/DECISIONS.md, D1). Tokens opacos:
// el store solo ve digests SHA-256 (hex), nunca el token en claro.

export type OpenAppSession = {
  operatorId: string;
  phone: string;
  scope: AppSessionScope;
  label?: string;
  /** Usuario de prueba con correo y contraseña (D23). */
  via?: "password";
  accessHash: string;
  refreshHash: string;
  now: Date;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
};

export type AppSessionAccess = Pick<
  AppSession,
  "id" | "operatorId" | "phone" | "scope" | "via"
>;

export type RotateResult =
  | { status: "rotated"; session: AppSessionAccess }
  /** Un refresh ya usado volvió: se revocó toda la familia (posible robo). */
  | { status: "reused" }
  | { status: "invalid" };

export interface AppSessionStore {
  /** Abre una familia nueva tras verificar el OTP. Devuelve el id de sesión. */
  open(session: OpenAppSession): Promise<string>;
  /** Sesión vigente para ese digest de acceso; null si venció o se revocó. */
  access(accessHash: string, now: Date): Promise<AppSessionAccess | null>;
  /**
   * Canjea un refresh vigente por un par nuevo, una sola vez y de forma
   * atómica. Un refresh ya canjeado revoca toda la familia (`reused`).
   */
  rotate(
    refreshHash: string,
    next: {
      accessHash: string;
      refreshHash: string;
      accessExpiresAt: Date;
      refreshExpiresAt: Date;
    },
    now: Date,
  ): Promise<RotateResult>;
  /** Sesiones vigentes de la operadora (sin digests), más reciente primero. */
  list(operatorId: string, now: Date): Promise<AppSession[]>;
  /** Revoca una sesión (y su familia) solo si es de esa operadora. */
  revoke(
    sessionId: string,
    operatorId: string,
    now: Date,
  ): Promise<"revoked" | "none">;
  /**
   * Alta confirmada: las sesiones `signup` de esa operadora pasan a
   * `operator` sin pedir otro código.
   */
  promote(operatorId: string, now: Date): Promise<void>;
}
