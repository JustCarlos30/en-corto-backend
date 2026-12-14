import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountBank,
  BANK_POLL_DEADLINE_MS,
  BANK_REGISTER_MAX_ATTEMPTS,
  type BankClaim,
  type BankRegistrar,
  type BankRegistrationStore,
  createManualBankRegistrar,
  processNextBankRegistration,
  receivingBankAccount,
  retryDelay,
} from "./index.js";

const CLABE = "002010077777777771";
const PEY_ID = "01JBAVWE4NS5TGXHWGMX3KH23Q";
const now = new Date("2026-12-10T12:00:00Z");

const account = (bank: AccountBank): Account & { bank: AccountBank } => ({
  operatorId: "op1",
  phone: "5215511112222",
  status: "activa",
  businessId: "c1",
  profile: {
    name: "Ana",
    clinic: "Nutri Ana",
    priceMinor: 65_000,
    depositMinor: 0,
    clabe: CLABE,
    holder: "Ana López",
  },
  bank,
  createdAt: now.toISOString(),
});

/** Almacén de una sola cuenta: entrega el reclamo y guarda lo que se escribe. */
function storeWith(claim: Omit<BankClaim, "claim"> | null) {
  const finished: AccountBank[] = [];
  const store: BankRegistrationStore = {
    claimBank: vi.fn(async () => (claim ? { ...claim, claim: "tok" } : null)),
    finishBank: vi.fn(async (_id, token, bank, registered) => {
      finished.push(bank);
      // Solo el resultado de la CLABE que se registró.
      return token === "tok" && registered.clabe === CLABE;
    }),
  };
  return { store, finished };
}

const registrar = (over: Partial<BankRegistrar> = {}): BankRegistrar => ({
  register: vi.fn(async () => ({ status: "unknown" as const })),
  lookup: vi.fn(async () => ({ status: "not_found" as const })),
  ...over,
});

async function run(
  bank: AccountBank,
  reg: BankRegistrar,
  opts: { stale?: boolean; at?: Date } = {},
) {
  const { store, finished } = storeWith({
    account: account(bank),
    stale: opts.stale ?? false,
  });
  const lines: string[] = [];
  const did = await processNextBankRegistration({
    store,
    registrar: reg,
    now: opts.at ?? now,
    log: (l) => lines.push(l),
  });
  return { did, bank: finished[0], lines };
}

describe("registro de CLABE en pey", () => {
  it("sin trabajo no hace nada", async () => {
    const { store } = storeWith(null);
    expect(
      await processNextBankRegistration({
        store,
        registrar: registrar(),
        now,
      }),
    ).toBe(false);
  });

  it("registra y queda pendiente con sondeo programado", async () => {
    const reg = registrar({
      register: vi.fn(async () => ({
        status: "registered" as const,
        peyId: PEY_ID,
        codiStatus: "PENDING" as const,
      })),
    });
    const { did, bank, lines } = await run({ status: "registrando" }, reg);
    expect(did).toBe(true);
    expect(reg.register).toHaveBeenCalledWith({
      clabe: CLABE,
      holder: "Ana López",
      alias: "Nutri Ana",
      entity: "PERSON",
    });
    expect(bank).toMatchObject({
      peyId: PEY_ID,
      status: "pendiente",
      codiStatus: "PENDING",
      registeredAt: now.toISOString(),
      nextAt: "2026-12-10T12:10:00.000Z",
    });
    // Nunca datos personales en logs.
    expect(lines.join("\n")).not.toMatch(/0020100|Ana|5215511/);
  });

  it("escribe el resultado atado a la CLABE y el titular registrados", async () => {
    const { store } = storeWith({
      account: account({ status: "registrando" }),
      stale: false,
    });
    await processNextBankRegistration({
      store,
      registrar: registrar({
        register: vi.fn(async () => ({
          status: "registered" as const,
          peyId: PEY_ID,
          codiStatus: "PENDING" as const,
        })),
      }),
      now,
    });
    expect(store.finishBank).toHaveBeenCalledWith(
      "op1",
      "tok",
      expect.objectContaining({ status: "pendiente" }),
      { clabe: CLABE, holder: "Ana López" },
    );
  });

  it("si pey la activa al momento, queda activa", async () => {
    const reg = registrar({
      register: vi.fn(async () => ({
        status: "registered" as const,
        peyId: PEY_ID,
        codiStatus: "ACTIVE" as const,
      })),
    });
    const { bank } = await run({ status: "registrando" }, reg);
    expect(bank).toMatchObject({ status: "activa", peyId: PEY_ID });
    expect(bank?.nextAt).toBeUndefined();
  });

  it("rechazo definitivo guarda el código", async () => {
    const reg = registrar({
      register: vi.fn(async () => ({
        status: "rejected" as const,
        reason: "INVALID_CLABE",
      })),
    });
    const { bank, lines } = await run({ status: "registrando" }, reg);
    expect(bank).toMatchObject({
      status: "rechazada",
      reason: "INVALID_CLABE",
    });
    expect(lines[0]).toContain("INVALID_CLABE");
  });

  it("429/503 reintenta con backoff y se rinde a los N intentos", async () => {
    const reg = registrar({
      register: vi.fn(async () => ({
        status: "retry" as const,
        reason: "CALL_LIMIT_REACHED",
      })),
    });
    const first = await run({ status: "registrando" }, reg);
    expect(first.bank).toMatchObject({
      status: "por-registrar",
      attempts: 1,
      nextAt: new Date(now.getTime() + retryDelay(1)).toISOString(),
    });
    expect(retryDelay(3)).toBe(4 * 60_000);
    expect(retryDelay(50)).toBe(6 * 3_600_000);
    const last = await run(
      { status: "registrando", attempts: BANK_REGISTER_MAX_ATTEMPTS - 1 },
      reg,
    );
    expect(last.bank).toMatchObject({
      status: "pendiente-manual",
      reason: "REINTENTOS",
    });
  });

  it("resultado incierto no se reintenta: revisión manual", async () => {
    const { bank } = await run({ status: "registrando" }, registrar());
    expect(bank).toMatchObject({
      status: "pendiente-manual",
      reason: "INCIERTO",
    });
    // Reclamo vencido de otro worker: tampoco se vuelve a mandar.
    const reg = registrar();
    const stale = await run({ status: "registrando" }, reg, { stale: true });
    expect(reg.register).not.toHaveBeenCalled();
    expect(stale.bank).toMatchObject({ reason: "INCIERTO" });
  });

  it("sin CLABE válida no llama a pey", async () => {
    const reg = registrar();
    const { store, finished } = storeWith({
      account: (() => {
        const { profile: _profile, ...rest } = account({
          status: "registrando",
        });
        return rest;
      })(),
      stale: false,
    });
    await processNextBankRegistration({ store, registrar: reg, now });
    expect(reg.register).not.toHaveBeenCalled();
    expect(finished[0]).toMatchObject({
      status: "rechazada",
      reason: "SIN_CLABE",
    });
  });

  it("registrar manual deja pendiente-manual", async () => {
    const { bank } = await run(
      { status: "registrando" },
      createManualBankRegistrar(),
    );
    expect(bank).toMatchObject({
      status: "pendiente-manual",
      reason: "MANUAL",
    });
  });

  it("sondea pendiente hasta activa o rechazada", async () => {
    const pending: AccountBank = {
      status: "pendiente",
      peyId: PEY_ID,
      codiStatus: "PENDING",
      registeredAt: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
    };
    const still = await run(
      pending,
      registrar({
        lookup: vi.fn(async () => ({
          status: "found" as const,
          codiStatus: "PROCESSING" as const,
        })),
      }),
    );
    expect(still.bank).toMatchObject({
      status: "pendiente",
      codiStatus: "PROCESSING",
      peyId: PEY_ID,
      nextAt: "2026-12-10T13:00:00.000Z",
    });
    const active = await run(
      pending,
      registrar({
        lookup: vi.fn(async () => ({
          status: "found" as const,
          codiStatus: "ACTIVE" as const,
        })),
      }),
    );
    expect(active.bank).toMatchObject({ status: "activa", peyId: PEY_ID });
    const error = await run(
      pending,
      registrar({
        lookup: vi.fn(async () => ({
          status: "found" as const,
          codiStatus: "ERROR" as const,
          reason: "CODI_ERROR",
        })),
      }),
    );
    expect(error.bank).toMatchObject({
      status: "rechazada",
      reason: "CODI_ERROR",
    });
  });

  it("errores de pey al sondear esperan; 404 o plazo vencido van a manual", async () => {
    const pending: AccountBank = {
      status: "pendiente",
      peyId: PEY_ID,
      registeredAt: now.toISOString(),
    };
    const busy = await run(
      pending,
      registrar({
        lookup: vi.fn(async () => ({
          status: "retry" as const,
          reason: "RED",
        })),
      }),
    );
    expect(busy.bank).toMatchObject({
      status: "pendiente",
      attempts: 1,
      reason: "RED",
    });
    const gone = await run(pending, registrar());
    expect(gone.bank).toMatchObject({
      status: "pendiente-manual",
      reason: "NO_ENCONTRADA",
      peyId: PEY_ID,
    });
    const late = await run(
      pending,
      registrar({
        lookup: vi.fn(async () => ({
          status: "found" as const,
          codiStatus: "PENDING" as const,
        })),
      }),
      { at: new Date(now.getTime() + BANK_POLL_DEADLINE_MS) },
    );
    expect(late.bank).toMatchObject({
      status: "pendiente-manual",
      reason: "SIN_ACTIVAR",
    });
  });

  it("un error interno deja vencer el reclamo sin escribir", async () => {
    const { store, finished } = storeWith({
      account: account({ status: "registrando" }),
      stale: false,
    });
    const reg = registrar({
      register: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    expect(
      await processNextBankRegistration({ store, registrar: reg, now }),
    ).toBe(true);
    expect(finished).toEqual([]);
  });

  it("los cobros van a la cuenta propia solo si está activa", () => {
    expect(
      receivingBankAccount(account({ status: "activa", peyId: PEY_ID })),
    ).toBe(PEY_ID);
    expect(
      receivingBankAccount(account({ status: "pendiente", peyId: PEY_ID })),
    ).toBeUndefined();
    expect(receivingBankAccount(null)).toBeUndefined();
  });
});
