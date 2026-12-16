import {
  type Account,
  type AccountBank,
  type BankClaim,
  type BankRegistrationStore,
  type Charge,
  memoryEventOutbox,
  platformBank,
} from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { composeBankRegistration } from "./bank.js";

const PEY_ID = "01JBAVWE4NS5TGXHWGMX3KH23Q";
const account = (bank: AccountBank) =>
  ({
    operatorId: "op1",
    phone: "5215511112222",
    status: "activa",
    profile: {
      name: "Ana",
      clinic: "Nutri Ana",
      priceMinor: 1000,
      depositMinor: 0,
      clabe: "002010077777777771",
      holder: "Ana López",
    },
    bank,
    createdAt: "2026-12-10T12:00:00Z",
  }) as Account & { bank: AccountBank };

describe("composición del registro de CLABE", () => {
  it("publica bank.updated solo cuando el estado cambia y se guardó", async () => {
    const clock = new Date("2026-12-10T12:00:00Z");
    const mine = { ...account({ status: "registrando" }), businessId: "biz-1" };
    const queue: BankClaim[] = [
      { account: mine, claim: "a", stale: false },
      // Sondeo que sigue pendiente: sin evento.
      {
        account: {
          ...mine,
          bank: {
            status: "pendiente",
            peyId: PEY_ID,
            registeredAt: clock.toISOString(),
          },
        },
        claim: "b",
        stale: false,
      },
      // Cambió la CLABE a media petición: se descarta y no se anuncia.
      { account: mine, claim: "c", stale: false },
    ];
    const events = memoryEventOutbox();
    let saved = 0;
    const bank = composeBankRegistration({
      config: {
        registrar: "pey",
        apiKey: "sk",
        routing: false,
        requireOwnAccount: false,
      },
      store: {
        claimBank: async () => queue.shift() ?? null,
        finishBank: async () => ++saved < 3,
      },
      accounts: { get: async () => null },
      registrar: {
        register: async () => ({
          status: "rejected",
          reason: "INVALID_REQUEST",
        }),
        lookup: async () => ({ status: "found", codiStatus: "PENDING" }),
      },
      events,
      now: () => clock,
      log: () => {},
    });
    expect(await bank.processBanks()).toBe(true);
    expect(events.events).toEqual([
      expect.objectContaining({
        businessId: "biz-1",
        operatorId: "op1",
        type: "bank.updated",
        data: { status: "rechazada" },
      }),
    ]);
    // Ni CLABE ni titular en el evento.
    expect(JSON.stringify(events.events)).not.toMatch(/0020100|López/);
  });

  it("registra con pey vía transport y descansa cuando no hay trabajo", async () => {
    let clock = new Date("2026-12-10T12:00:00Z");
    const queue: BankClaim[] = [
      { account: account({ status: "registrando" }), claim: "t", stale: false },
    ];
    const finished: AccountBank[] = [];
    const store: BankRegistrationStore = {
      claimBank: vi.fn(async () => queue.shift() ?? null),
      finishBank: vi.fn(async (_id, _claim, bank) => {
        finished.push(bank);
        return true;
      }),
    };
    const transport = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: PEY_ID, codiStatus: "PENDING" }), {
          status: 200,
        }),
    );
    const bank = composeBankRegistration({
      config: {
        registrar: "pey",
        apiKey: "sk",
        routing: false,
        requireOwnAccount: false,
      },
      store,
      accounts: { get: async () => null },
      transport: transport as unknown as typeof fetch,
      now: () => clock,
      log: () => {},
    });
    expect(await bank.processBanks()).toBe(true);
    expect(finished[0]).toMatchObject({ status: "pendiente", peyId: PEY_ID });
    expect(bank.gatewayRouting).toBeUndefined();
    // Sin trabajo: no vuelve a Mongo durante 30 s.
    expect(await bank.processBanks()).toBe(false);
    const calls = vi.mocked(store.claimBank).mock.calls.length;
    expect(await bank.processBanks()).toBe(false);
    expect(vi.mocked(store.claimBank).mock.calls.length).toBe(calls);
    clock = new Date(clock.getTime() + 31_000);
    await bank.processBanks();
    expect(vi.mocked(store.claimBank).mock.calls.length).toBe(calls + 1);
  });

  it("manual no llama a pey para registrar", async () => {
    const queue: BankClaim[] = [
      { account: account({ status: "registrando" }), claim: "t", stale: false },
    ];
    const finished: AccountBank[] = [];
    const transport = vi.fn();
    const bank = composeBankRegistration({
      config: { registrar: "manual", routing: false, requireOwnAccount: false },
      store: {
        claimBank: async () => queue.shift() ?? null,
        finishBank: async (_id, _c, b) => {
          finished.push(b);
          return true;
        },
      },
      accounts: { get: async () => null },
      transport: transport as unknown as typeof fetch,
      log: () => {},
    });
    await bank.processBanks();
    expect(transport).not.toHaveBeenCalled();
    expect(finished[0]).toMatchObject({ status: "pendiente-manual" });
  });

  it("con BANK_ROUTING=on resuelve la cuenta activa del dueño del cobro", async () => {
    const get = vi.fn(async (id: string) =>
      id === "op1" ? account({ status: "activa", peyId: PEY_ID }) : null,
    );
    const bank = composeBankRegistration({
      config: { registrar: "manual", routing: true, requireOwnAccount: false },
      store: { claimBank: async () => null, finishBank: async () => false },
      accounts: { get },
    });
    expect(
      await bank.gatewayRouting?.bankAccountFor?.({
        operatorId: "op1",
      } as Charge),
    ).toBe(PEY_ID);
    expect(
      await bank.gatewayRouting?.bankAccountFor?.({
        operatorId: "otro",
      } as Charge),
    ).toBeUndefined();
  });

  it("la CLABE reservada de su dueña (activa sin peyId, D22) no va a pey y cobra con la cuenta de la plataforma", async () => {
    const owner = {
      ...account(platformBank(new Date("2026-12-15T12:00:00Z"))),
      platformClabeOwner: true as const,
    };
    // La cola solo entrega por-registrar, registrando y pendiente: esta no.
    const claimBank = vi.fn(async () => null);
    const transport = vi.fn();
    const bank = composeBankRegistration({
      config: {
        registrar: "pey",
        apiKey: "sk",
        routing: true,
        requireOwnAccount: false,
      },
      store: { claimBank, finishBank: async () => false },
      accounts: { get: async () => owner },
      transport: transport as unknown as typeof fetch,
      log: () => {},
    });
    expect(await bank.processBanks()).toBe(false);
    expect(transport).not.toHaveBeenCalled();
    // Sin `bankAccountId` propio: el gateway usa PEY_BANK_ACCOUNT_ID.
    expect(
      await bank.gatewayRouting?.bankAccountFor?.({
        operatorId: "op1",
      } as Charge),
    ).toBeUndefined();
  });
});
