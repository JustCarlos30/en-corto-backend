import { createPeyBankRegistrar } from "@encorto/adapter-pey";
import {
  type AccountStore,
  type BankRegistrar,
  type BankRegistrationStore,
  type Charge,
  createManualBankRegistrar,
  processNextBankRegistration,
  receivingBankAccount,
} from "@encorto/application";
import type { readBankRegistration } from "@encorto/config";

// Composición del registro de CLABE en pey (worker). main.ts la conecta así:
//   const bankCfg = readBankRegistration(process.env, cfg.mode);
//   const bank = bankCfg && accounts && composeBankRegistration({
//     config: bankCfg, accounts, store: await mongo.openBankRegistrationStore() });
//   runWorker({ ..., ...(bank ? { processBanks: bank.processBanks } : {}) })
//   createPeyGateway({ ...config, ...(bank?.bankAccountFor ? { bankAccountFor: bank.bankAccountFor } : {}) })

export type BankRegistrationConfig = NonNullable<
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
        });
        if (!did) break;
        worked = true;
      }
      if (!worked) idleUntil = now().getTime() + IDLE_MS;
      return worked;
    },
    /** Para `createPeyGateway`: cuenta propia ya activa, o la de la plataforma. */
    ...(deps.config.routing
      ? {
          bankAccountFor: async (charge: Charge) =>
            receivingBankAccount(await deps.accounts.get(charge.operatorId)),
        }
      : {}),
  };
}
