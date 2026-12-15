import type { createPeyReceiver } from "@encorto/adapter-pey";
import {
  type AccountStore,
  type PaymentEvent,
  type PaymentStore,
  receivingBankAccount,
} from "@encorto/application";
import type { ApiDependencies } from "./http/types.js";

// POST /webhooks/pey después de la firma: a qué cola va el aviso y, si pey lo
// firmó para la CLABE propia de un consultorio (BANK_ROUTING), si esa cuenta es
// de verdad la activa del dueño del cobro. Nada de esto acredita: el worker
// sigue exigiendo la consulta PAID con id, monto y tipo (paymentMatches).

type Receive = NonNullable<ApiDependencies["payments"]>["receive"];

export function createPaymentReceive(deps: {
  decode: ReturnType<typeof createPeyReceiver>;
  /** Cola del consultorio de la plataforma. */
  platform: PaymentStore;
  platformBusinessId?: string;
  /** Cuentas propias (BUSINESS_SIGNUP=on, ADR 0017). */
  tenants?: {
    /** Consultorio dueño del cobro guardado. */
    owner(event: PaymentEvent): Promise<string | undefined>;
    /** Consultorio y operadora del cobro guardado (nunca del aviso). */
    chargeAccount(
      event: PaymentEvent,
    ): Promise<{ businessId: string; operatorId: string } | undefined>;
    storeFor(businessId: string): Promise<PaymentStore>;
    accounts?: Pick<AccountStore, "get">;
  };
  log?: (line: string) => void;
}): Receive {
  const log = deps.log ?? ((line: string) => console.error(line));
  /** ¿`bankAccountId` es la cuenta de pey activa del dueño del cobro? */
  const ownAccount = async (event: PaymentEvent, bankAccountId: string) => {
    const tenants = deps.tenants;
    if (!tenants?.accounts) return false;
    const charge = await tenants.chargeAccount(event);
    if (!charge || charge.businessId === deps.platformBusinessId) return false;
    const account = await tenants.accounts.get(charge.operatorId);
    return (
      !!account &&
      account.businessId === charge.businessId &&
      receivingBankAccount(account) === bankAccountId
    );
  };
  return async (raw, headers, now) => {
    const decoded = deps.decode(raw, headers, now);
    if (decoded.kind === "invalid")
      return { status: decoded.status, result: "rejected" };
    if (decoded.kind === "ignored") return { status: 200, result: "ignored" };
    if (
      decoded.kind === "tenant" &&
      !(await ownAccount(decoded.event, decoded.bankAccountId))
    ) {
      // Sin ids ni montos: solo el motivo, para encontrarlo en el log.
      log(
        "pey: aviso firmado para una cuenta que no es la de la plataforma ni la cuenta activa del consultorio dueño del cobro; rechazado (401)",
      );
      return { status: 401, result: "rejected" };
    }
    // Cobro de una cuenta propia: el aviso va a la cola de su consultorio.
    const owner = deps.tenants
      ? await deps.tenants.owner(decoded.event)
      : undefined;
    const store =
      deps.tenants && owner && owner !== deps.platformBusinessId
        ? await deps.tenants.storeFor(owner)
        : deps.platform;
    return { status: 200, result: await store.receive(decoded.event, now) };
  };
}
