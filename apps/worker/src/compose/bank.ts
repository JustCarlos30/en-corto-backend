import { createPeyBankRegistrar } from "@encorto/adapter-pey";
import {
  type Account,
  type AccountStore,
  type BankRegistrar,
  type BankRegistrationStore,
  type Charge,
  createManualBankRegistrar,
  type EventOutbox,
  processNextBankRegistration,
  receivingBankAccount,
} from "@encorto/application";
import type { readBankRegistration } from "@encorto/config";

// Composición del registro de CLABE en pey (worker). main.ts la conecta así:
//   const bankCfg = readBankRegistration(process.env, cfg.mode);
//   const bank = bankCfg && accounts && composeBankRegistration({
//     config: bankCfg, accounts, store: await mongo.openBankRegistrationStore() });
//   runWorker({ ..., ...(bank ? { processBanks: bank.processBanks } : {}) })
//   createPeyGateway({ ...config, ...bank?.gatewayRouting })

type AppBankStatus = NonNullable<Account["bank"]>["status"];

type BankRegistrationConfig = NonNullable<
  ReturnType<typeof readBankRegistration>
>;

/** Registros por vuelta del bucle; cada uno cuesta a lo más una llamada a pey. */
const BATCH = 5;
/** Sin trabajo, no volver a consultar Mongo antes de esto. */
const IDLE_MS = 30_000;

export function composeBankRegistration(deps: {
  config: BankRegistrationConfig;
  store: BankRegistrationStore;
  accounts: Pick<AccountStore, "get">;
  /** Outbox de la API v1: publica `bank.updated` al cambiar el estado. */
  events?: EventOutbox;
  /** Solo pruebas: sustituye el registrar elegido por la configuración. */
  registrar?: BankRegistrar;
  transport?: typeof fetch;
  now?: () => Date;
  log?: (line: string) => void;
}) {
  const now = deps.now ?? (() => new Date());
  const pey = deps.config.apiKey
    ? createPeyBankRegistrar({
        apiKey: deps.config.apiKey,
        ...(deps.transport ? { transport: deps.transport } : {}),
      })
    : undefined;
  const registrar =
    deps.registrar ??
    (deps.config.registrar === "pey" && pey
      ? pey
      : createManualBankRegistrar(pey?.lookup));
  const log = deps.log ?? ((line: string) => console.info(line));
  const events = deps.events;
  // Solo el estado: el motivo y la frase se leen en GET /v1/me.
  const announce = events
    ? async (
        account: { operatorId: string; businessId?: string },
        bank: { status: AppBankStatus },
      ) => {
        if (!account.businessId) return;
        await events.publish(
          {
            businessId: account.businessId,
            operatorId: account.operatorId,
            type: "bank.updated",
            data: { status: bank.status },
          },
          now(),
        );
      }
    : undefined;
  let idleUntil = 0;
  return {
    /** Tarea del bucle del worker; true si procesó algo. */
    async processBanks(): Promise<boolean> {
      if (now().getTime() < idleUntil) return false;
      let worked = false;
      for (let i = 0; i < BATCH; i++) {
        const did = await processNextBankRegistration({
          store: deps.store,
          registrar,
          now: now(),
          log,
          ...(announce ? { announce } : {}),
        });
        if (!did) break;
        worked = true;
      }
      if (!worked) idleUntil = now().getTime() + IDLE_MS;
      return worked;
    },
    /**
     * Para `createPeyGateway`: cuenta propia ya activa; sin ella, la de la
     * plataforma (`on`) o ningún cobro (`required`).
     */
    ...(deps.config.routing
      ? {
          gatewayRouting: {
            bankAccountFor: async (charge: Charge) =>
              receivingBankAccount(await deps.accounts.get(charge.operatorId)),
            requireOwnAccount: deps.config.requireOwnAccount,
          },
        }
      : {}),
    /** Solo con `required`: ¿la operadora ya tiene su CLABE activa en pey? */
    ...(deps.config.requireOwnAccount
      ? {
          canCharge: async (operatorId: string) =>
            Boolean(receivingBankAccount(await deps.accounts.get(operatorId))),
        }
      : {}),
  };
}
