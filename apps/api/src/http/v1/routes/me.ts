// /v1 · Perfil de la operadora y del consultorio.
// Contrato: docs/api/openapi.yaml. Perfil de `AccountStore`; la CLABE sale
// enmascarada (últimos 4). Cambiar CLABE o titular re-registra en pey:
// `bank.status` vuelve a `por-registrar`.
import {
  type AppProfileStore,
  appMe,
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
};

// GET /v1/me
export const getMe = operation<"operator">({
  operationId: "getMe",
  method: "GET",
  path: "/me",
  auth: "operator",
  handler: async (ctx) => {
    const deps = need(ctx.deps.me);
    await throttle(ctx, "default", ctx.caller.operatorId);
    const account = (await deps.accounts?.get(ctx.caller.operatorId)) ?? null;
    send(ctx, 200, appMe(ctx.caller, account));
  },
});

// PATCH /v1/me
export const updateMe = operation<"operator">({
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
    );
    if (result === "no_profile")
      throw new V1Error("conflict", "Tu número no tiene perfil editable.");
    if (result === "conflict") throw new V1Error("conflict");
    if ("error" in result) throw new V1Error("unprocessable", result.error);
    send(ctx, 200, appMe(ctx.caller, result.account));
  },
});

export const meOperations: V1Operation[] = [getMe, updateMe];
