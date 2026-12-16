// /v1 · Perfil de la operadora y del consultorio.
// Contrato: docs/api/openapi.yaml. Perfil de `AccountStore`; la CLABE sale
// enmascarada (últimos 4). Cambiar CLABE o titular re-registra en pey:
// `bank.status` vuelve a `por-registrar`.
import {
  type AppProfileStore,
  appMe,
  CLABE_TAKEN_MESSAGE,
  type DemoBudgetConfig,
  type PlatformClabe,
  retryBankRegistration,
  updateAppProfile,
} from "@encorto/application";
import { V1Error } from "../errors.js";
import { need, readJson, send, throttle } from "../http.js";
import { operation, type V1Operation } from "../types.js";

/** Deps de este recurso (`deps.v1.me`). */
export type MeDeps = {
  /**
   * Cuentas (ADR 0017). Sin esto solo hay operadoras fijas: el perfil sale
   * sin `profile` ni `bank` y PATCH responde 409.
   */
  accounts?: AppProfileStore;
  /** PLATFORM_CLABE_SHA256: CLABE reservada de la plataforma (D22). */
  platformClabe?: PlatformClabe;
  /** Cómo le llega la invitación al cliente (D26); por omisión `window`. */
  clientChannel?: "template" | "window";
  /** BANK_ROUTING=required (ver `appMe`). */
  requireOwnAccount?: boolean;
  /** D41: DEMO_BUDGET_USD, para `Me.demo` (solo lectura). */
  demo?: DemoBudgetConfig;
};

// GET /v1/me
const getMe = operation<"operator">({
  operationId: "getMe",
  method: "GET",
  path: "/me",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.me);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const account = (await deps.accounts?.get(ctx.caller.operatorId)) ?? null;
    send(
      ctx,
      200,
      appMe(ctx.caller, account, deps.clientChannel, {
        requireOwnAccount: Boolean(deps.requireOwnAccount),
        ...(deps.demo ? { demo: deps.demo } : {}),
      }),
    );
  },
});

// PATCH /v1/me
const updateMe = operation<"operator">({
  operationId: "updateMe",
  method: "PATCH",
  path: "/me",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.me);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const body = await readJson(ctx);
    if (!deps.accounts)
      throw new V1Error("conflict", "Tu número no tiene perfil editable.");
    const result = await updateAppProfile(
      deps.accounts,
      ctx.caller.operatorId,
      body,
      ctx.clock.date(),
      deps.platformClabe,
    );
    if (result === "no_profile")
      throw new V1Error("conflict", "Tu número no tiene perfil editable.");
    if (result === "conflict") throw new V1Error("conflict");
    if (result === "clabe_taken")
      throw new V1Error("clabe_taken", CLABE_TAKEN_MESSAGE);
    if ("error" in result) throw new V1Error("unprocessable", result.error);
    send(
      ctx,
      200,
      appMe(ctx.caller, result.account, deps.clientChannel, {
        requireOwnAccount: Boolean(deps.requireOwnAccount),
        ...(deps.demo ? { demo: deps.demo } : {}),
      }),
    );
  },
});

// POST /v1/me/bank/retry
// Vuelve a poner en fila una CLABE rechazada. El api solo cambia el estado en
// `accounts`; el registro con pey lo hace el worker (nada de dinero aquí).
const retryBankRegistrationOp = operation<"operator">({
  operationId: "retryBankRegistration",
  method: "POST",
  path: "/me/bank/retry",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.me);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const accounts = deps.accounts;
    if (!accounts)
      throw new V1Error("conflict", "Tu número no tiene perfil editable.");
    const retryBank = accounts.retryBank?.bind(accounts);
    if (!retryBank) throw new V1Error("not_implemented");
    const result = await retryBankRegistration(
      { get: (id) => accounts.get(id), retryBank },
      ctx.caller.operatorId,
      ctx.clock.date(),
    );
    if (result === "no_profile")
      throw new V1Error("conflict", "Tu número no tiene perfil editable.");
    if (result === "conflict") throw new V1Error("conflict");
    if (result.status === "not_retryable")
      throw new V1Error(
        "conflict",
        result.account.bank?.status === "activa"
          ? "Tu CLABE ya está activa."
          : "Estamos revisando tu registro a mano; no hace falta reintentar.",
      );
    send(
      ctx,
      202,
      appMe(ctx.caller, result.account, deps.clientChannel, {
        requireOwnAccount: Boolean(deps.requireOwnAccount),
        ...(deps.demo ? { demo: deps.demo } : {}),
      }),
    );
  },
});

export const meOperations: V1Operation[] = [
  getMe,
  updateMe,
  retryBankRegistrationOp,
];
