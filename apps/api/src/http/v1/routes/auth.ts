// /v1 · Entrar con el teléfono: código por WhatsApp, tokens opacos y sesiones (DECISIONS.md D1-D3).
// Contrato: docs/api/openapi.yaml. Reutilizar OtpStore/OtpSender, AppSessionStore y `hashAppToken` (../authenticate.ts). Topes con `throttle` por teléfono e IP.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.auth`); las define quien lo implemente. */
export type AuthDeps = Record<string, never>;

// POST /v1/auth/otp
export const requestOtp = operation<"public">({
  operationId: "requestOtp",
  method: "POST",
  path: "/auth/otp",
  auth: "public",
  handler: async () => notImplemented(),
});

// POST /v1/auth/otp/verify
export const verifyOtp = operation<"public">({
  operationId: "verifyOtp",
  method: "POST",
  path: "/auth/otp/verify",
  auth: "public",
  handler: async () => notImplemented(),
});

// POST /v1/auth/refresh
export const refreshSession = operation<"public">({
  operationId: "refreshSession",
  method: "POST",
  path: "/auth/refresh",
  auth: "public",
  handler: async () => notImplemented(),
});

// POST /v1/auth/logout
export const logout = operation<"phone">({
  operationId: "logout",
  method: "POST",
  path: "/auth/logout",
  auth: "phone",
  handler: async () => notImplemented(),
});

// GET /v1/auth/sessions
export const listSessions = operation<"phone">({
  operationId: "listSessions",
  method: "GET",
  path: "/auth/sessions",
  auth: "phone",
  handler: async () => notImplemented(),
});

// DELETE /v1/auth/sessions/{id}
export const revokeSession = operation<"phone">({
  operationId: "revokeSession",
  method: "DELETE",
  path: "/auth/sessions/{id}",
  auth: "phone",
  handler: async () => notImplemented(),
});

export const authOperations: V1Operation[] = [
  requestOtp,
  verifyOtp,
  refreshSession,
  logout,
  listSessions,
  revokeSession,
];
