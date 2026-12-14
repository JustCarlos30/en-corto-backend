// /v1 · Alta desde la app: teléfono verificado sin cuenta → borrador → activa (ADR 0017).
// Contrato: docs/api/openapi.yaml. Reutilizar `parseSignup`, `AccountStore.saveDraft` y `confirmSignup`; al confirmar, `AppSessionStore.promote`. Nada de modelo: el borrador lo arma el formulario.
import { notImplemented } from "../errors.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.signup`); las define quien lo implemente. */
export type SignupDeps = Record<string, never>;

// GET /v1/signup/draft
export const getSignupDraft = operation<"phone">({
  operationId: "getSignupDraft",
  method: "GET",
  path: "/signup/draft",
  auth: "phone",
  handler: async () => notImplemented(),
});

// PUT /v1/signup/draft
export const putSignupDraft = operation<"phone">({
  operationId: "putSignupDraft",
  method: "PUT",
  path: "/signup/draft",
  auth: "phone",
  handler: async () => notImplemented(),
});

// POST /v1/signup/confirm
export const confirmSignup = operation<"phone">({
  operationId: "confirmSignup",
  method: "POST",
  path: "/signup/confirm",
  auth: "phone",
  handler: async () => notImplemented(),
});

export const signupOperations: V1Operation[] = [
  getSignupDraft,
  putSignupDraft,
  confirmSignup,
];
