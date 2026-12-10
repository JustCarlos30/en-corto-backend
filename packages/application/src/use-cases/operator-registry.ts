import type { Account, AccountStore } from "../ports/account-store.js";

// Registro en memoria de operadoras (ADR 0017): fijas de la configuración más
// cuentas activas. `has` sigue siendo síncrono para los puntos que ya lo usan.

/** `businessId` ausente = consultorio de la plataforma (operadoras fijas). */
export type OperatorEntry = { phone: string; businessId?: string };

export type OperatorRegistry = ReturnType<typeof createOperatorRegistry>;

export function createOperatorRegistry(
  fixed: ReadonlyMap<string, string>,
  accounts?: AccountStore,
) {
  let dynamic = new Map<string, OperatorEntry>();
  const entry = (a: Account): [string, OperatorEntry] | undefined =>
    a.status === "activa" && a.businessId
      ? [a.operatorId, { phone: a.phone, businessId: a.businessId }]
      : undefined;
  const refresh = async () => {
    if (!accounts) return;
    const list = await accounts.active();
    const next = new Map<string, OperatorEntry>();
    for (const a of list) {
      const e = entry(a);
      if (e) next.set(e[0], e[1]);
    }
    dynamic = next;
  };
  return {
    has: (id: string) => fixed.has(id) || dynamic.has(id),
    get: (id: string): OperatorEntry | undefined => {
      const phone = fixed.get(id);
      return phone ? { phone } : dynamic.get(id);
    },
    /** Una cuenta recién activada por este proceso, sin esperar al refresco. */
    add: (account: Account) => {
      const e = entry(account);
      if (e && !fixed.has(e[0])) dynamic.set(e[0], e[1]);
    },
    refresh,
    /** Negocios de las cuentas activas (para el mantenimiento por consultorio). */
    businesses: () => [...dynamic.entries()],
    /** Refresca cada `ms` hasta que `signal` aborte; los fallos se reintentan. */
    start: (signal: AbortSignal, ms = 5000) => {
      const timer = setInterval(() => {
        void refresh().catch(() =>
          console.error("Operator registry refresh failed"),
        );
      }, ms);
      timer.unref?.();
      signal.addEventListener("abort", () => clearInterval(timer), {
        once: true,
      });
    },
  };
}
