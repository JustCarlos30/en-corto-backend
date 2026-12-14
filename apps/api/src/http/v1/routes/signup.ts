// /v1 · Alta desde la app: teléfono verificado sin cuenta → borrador → activa (ADR 0017).
// Contrato: docs/api/openapi.yaml. Mismo `parseSignup` y `confirmSignup` que el
// alta por chat (app-signup.ts); al confirmar, `AppSessionStore.promote`.
import {
  type Account,
  type AccountStore,
  confirmAppSignup,
  saveSignupDraft,
  signupDraft,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, readJson, send } from "../http.js";
import { type V1Operation, operation } from "../types.js";

/** Deps de este recurso (`deps.v1.signup`). */
export type SignupDeps = {
  accounts: AccountStore;
  /** Registro en memoria del proceso: la cuenta opera sin esperar al refresco. */
  onActivated?: (account: Account) => void;
};

const ACTIVE = "Tu cuenta ya está activa.";

// GET /v1/signup/draft
export const getSignupDraft = operation<"phone">({
  operationId: "getSignupDraft",
  method: "GET",
  path: "/signup/draft",
  auth: "phone",
  handler: async (ctx) => {
    const { accounts } = need(ctx.deps.signup);
    // Una operadora (fija o con cuenta) ya está activa aunque no tenga borrador.
    if (ctx.caller.kind === "operator") {
      send(ctx, 200, { status: "activa", draft: null });
      return;
    }
    send(ctx, 200, await signupDraft(accounts, ctx.caller.operatorId));
  },
});

// PUT /v1/signup/draft
export const putSignupDraft = operation<"phone">({
  operationId: "putSignupDraft",
  method: "PUT",
  path: "/signup/draft",
  auth: "phone",
  handler: async (ctx) => {
    const { accounts } = need(ctx.deps.signup);
    if (ctx.caller.kind === "operator") throw new V1Error("conflict", ACTIVE);
    const result = await saveSignupDraft(
      accounts,
      ctx.caller.operatorId,
      await readJson(ctx),
    );
    if (result.status === "invalid")
      throw new V1Error("unprocessable", result.message);
    if (result.status === "conflict") throw new V1Error("conflict", ACTIVE);
    send(ctx, 200, { draft: result.draft });
  },
});

// POST /v1/signup/confirm
export const confirmSignup = operation<"phone">({
  operationId: "confirmSignup",
  method: "POST",
  path: "/signup/confirm",
  auth: "phone",
  handler: async (ctx) => {
    const signup = need(ctx.deps.signup);
    if (ctx.caller.kind === "operator") throw new V1Error("conflict", ACTIVE);
    const me = await confirmAppSignup(
      {
        accounts: signup.accounts,
        sessions: ctx.deps.appSessions,
        ...(signup.onActivated ? { onActivated: signup.onActivated } : {}),
      },
      ctx.caller.operatorId,
      ctx.clock.date(),
    );
    if (!me)
      throw new V1Error(
        "conflict",
        "No hay borrador por confirmar o la cuenta ya está activa.",
      );
    send(ctx, 200, me);
  },
});

export const signupOperations: V1Operation[] = [
  getSignupDraft,
  putSignupDraft,
  confirmSignup,
];
