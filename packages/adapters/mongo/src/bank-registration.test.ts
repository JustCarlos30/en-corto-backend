import { randomUUID } from "node:crypto";
import {
  type AccountProfile,
  clabeCheckDigit,
  platformBank,
} from "@encorto/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openBankRegistrationStore } from "./accounts/bank-registration.js";
import { accountProfileWriter } from "./accounts/profile.js";
import { openAccountStore } from "./accounts/store.js";

const profile: AccountProfile = {
  name: "Ana",
  clinic: "Nutri Ana",
  priceMinor: 65_000,
  depositMinor: 0,
  clabe: "002010077777777771",
  holder: "Ana López",
};
const PEY_ID = "01JBAVWE4NS5TGXHWGMX3KH23Q";
/** CLABE sintética distinta por cuenta (una CLABE, una cuenta activa: D22). */
const clabeOf = (operatorId: string) => {
  const first17 = `01218${[...operatorId].map((c) => c.charCodeAt(0)).join("")}`
    .padEnd(17, "0")
    .slice(0, 17);
  return `${first17}${clabeCheckDigit(first17)}`;
};
/** La CLABE y el titular que el worker mandó a pey. */
const reg = (operatorId: string) => ({
  clabe: clabeOf(operatorId),
  holder: profile.holder,
});
const LEASE = 120_000;

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("cola de registro de CLABE contra Mongo real", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-10T15:00:00Z");
  const later = (ms: number) => new Date(now.getTime() + ms);
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`banks_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  async function signup(operatorId: string, mode: "live" | "preview" = "live") {
    const accounts = await openAccountStore(db, mode);
    await accounts.touch(operatorId, "5215511112222", now);
    await accounts.completeSignup(
      operatorId,
      { ...profile, clabe: clabeOf(operatorId) },
      `c${operatorId.padEnd(20, "0")}`,
      now,
    );
    return accounts;
  }

  it("reclama una sola vez, pasa a registrando y expone bank sin reclamo", async () => {
    const accounts = await signup("b1");
    const banks = await openBankRegistrationStore(db, "live");
    const preview = await openBankRegistrationStore(db, "preview");
    expect(await preview.claimBank(now, LEASE)).toBeNull();
    const claimed = await banks.claimBank(now, LEASE);
    expect(claimed).toMatchObject({
      stale: false,
      account: {
        operatorId: "b1",
        profile: { clabe: clabeOf("b1") },
        bank: { status: "registrando" },
      },
    });
    expect(claimed?.account.bank).not.toHaveProperty("claim");
    // Otro worker no la vuelve a tomar mientras el reclamo vive.
    expect(await banks.claimBank(now, LEASE)).toBeNull();
    expect((await accounts.get("b1"))?.bank).toEqual({ status: "registrando" });

    expect(
      await banks.finishBank("b1", "otro", { status: "activa" }, reg("b1")),
    ).toBe(false);
    expect(
      await banks.finishBank(
        "b1",
        claimed?.claim as string,
        {
          status: "pendiente",
          peyId: PEY_ID,
          nextAt: later(600_000).toISOString(),
          registeredAt: now.toISOString(),
        },
        reg("b1"),
      ),
    ).toBe(true);
    expect((await accounts.get("b1"))?.bank).toMatchObject({
      status: "pendiente",
      peyId: PEY_ID,
    });
    // El sondeo espera su `nextAt`.
    expect(await banks.claimBank(later(60_000), LEASE)).toBeNull();
    const poll = await banks.claimBank(later(600_000), LEASE);
    expect(poll?.account.bank).toMatchObject({ status: "pendiente" });
    await banks.finishBank(
      "b1",
      poll?.claim as string,
      {
        status: "activa",
        peyId: PEY_ID,
      },
      reg("b1"),
    );
    expect((await accounts.get("b1"))?.bank).toEqual({
      status: "activa",
      peyId: PEY_ID,
    });
  });

  it("un reclamo vencido en registrando vuelve como incierto", async () => {
    await signup("b2");
    const banks = await openBankRegistrationStore(db, "live");
    const first = await banks.claimBank(later(1), LEASE);
    expect(first?.account.operatorId).toBe("b2");
    const again = await banks.claimBank(later(LEASE + 2), LEASE);
    expect(again).toMatchObject({
      stale: true,
      account: { operatorId: "b2", bank: { status: "registrando" } },
    });
    // El reclamo viejo ya no puede escribir.
    expect(
      await banks.finishBank(
        "b2",
        first?.claim as string,
        {
          status: "activa",
        },
        reg("b2"),
      ),
    ).toBe(false);
    await banks.finishBank(
      "b2",
      again?.claim as string,
      {
        status: "pendiente-manual",
        reason: "INCIERTO",
      },
      reg("b2"),
    );
  });

  it("si la CLABE cambia a media petición, el resultado viejo se descarta", async () => {
    const accounts = await signup("b3");
    const banks = await openBankRegistrationStore(db, "live");
    const claimed = await banks.claimBank(later(LEASE * 10), LEASE);
    expect(claimed?.account.operatorId).toBe("b3");
    await accounts.setBank("b3", { status: "por-registrar" });
    expect(
      await banks.finishBank(
        "b3",
        claimed?.claim as string,
        {
          status: "activa",
          peyId: PEY_ID,
        },
        reg("b3"),
      ),
    ).toBe(false);
    expect((await accounts.get("b3"))?.bank).toEqual({
      status: "por-registrar",
    });
  });

  it("respeta el backoff de por-registrar", async () => {
    const accounts = await signup("b4", "preview");
    const banks = await openBankRegistrationStore(db, "preview");
    await accounts.setBank("b4", {
      status: "por-registrar",
      attempts: 2,
      nextAt: later(120_000).toISOString(),
    });
    expect(await banks.claimBank(now, LEASE)).toBeNull();
    expect(
      (await banks.claimBank(later(120_000), LEASE))?.account.bank,
    ).toMatchObject({ status: "registrando", attempts: 2 });
  });

  it("PATCH /me cambia la CLABE a media petición: el resultado viejo se descarta", async () => {
    const accounts = await signup("b5");
    const banks = await openBankRegistrationStore(db, "live");
    // Otras cuentas de pruebas anteriores pueden estar en la cola.
    let claimed = await banks.claimBank(later(LEASE * 20), LEASE);
    for (let i = 0; i < 5 && claimed?.account.operatorId !== "b5"; i++)
      claimed = await banks.claimBank(later(LEASE * 20), LEASE);
    expect(claimed?.account.operatorId).toBe("b5");
    const writer = accountProfileWriter(db, "live", accounts.get);
    const changed = await writer.updateProfile(
      "b5",
      reg("b5"),
      { ...profile, clabe: "002010077777777788" },
      true,
      later(LEASE * 20),
    );
    expect(changed).toMatchObject({ bank: { status: "por-registrar" } });
    expect(changed !== "clabe_taken" && changed?.bank).toEqual({
      status: "por-registrar",
    });
    // El worker termina con la CLABE vieja: no se aplica.
    expect(
      await banks.finishBank(
        "b5",
        claimed?.claim as string,
        { status: "pendiente", peyId: PEY_ID },
        reg("b5"),
      ),
    ).toBe(false);
    expect((await accounts.get("b5"))?.bank).toEqual({
      status: "por-registrar",
    });
    // La CLABE nueva se vuelve a registrar.
    let next = await banks.claimBank(later(LEASE * 20), LEASE);
    for (let i = 0; i < 5 && next?.account.operatorId !== "b5"; i++)
      next = await banks.claimBank(later(LEASE * 20), LEASE);
    expect(next?.account.profile?.clabe).toBe("002010077777777788");
  });

  it("reintento desde la app: solo una rechazada, y el worker la vuelve a reclamar", async () => {
    const accounts = await signup("b6");
    const banks = await openBankRegistrationStore(db, "live");
    const writer = accountProfileWriter(db, "live", accounts.get);
    await accounts.setBank("b6", {
      status: "rechazada",
      reason: "INVALID_REQUEST",
      attempts: 2,
    });
    const expected = { ...reg("b6"), status: "rechazada" as const };
    // Con otro estado esperado (cambió a la vez) no escribe.
    expect(
      await writer.retryBank(
        "b6",
        { ...reg("b6"), status: "activa" },
        { status: "por-registrar" },
        now,
      ),
    ).toBeNull();
    const queued = await writer.retryBank(
      "b6",
      expected,
      { status: "por-registrar", updatedAt: now.toISOString() },
      now,
    );
    // Se fueron el motivo y los intentos.
    expect(queued?.bank).toEqual({
      status: "por-registrar",
      updatedAt: now.toISOString(),
    });
    expect(
      await writer.retryBank("b6", expected, { status: "por-registrar" }, now),
    ).toBeNull();
    let claimed = await banks.claimBank(later(1000), LEASE);
    for (let i = 0; i < 5 && claimed?.account.operatorId !== "b6"; i++)
      claimed = await banks.claimBank(later(1000), LEASE);
    expect(claimed?.account.bank.status).toBe("registrando");
    // Sin `bank` (cuenta anterior al registro) también.
    await db
      .collection<{ _id: string }>("accounts")
      .updateOne({ _id: "b6" }, { $unset: { bank: "" } });
    expect(
      (
        await writer.retryBank(
          "b6",
          { ...reg("b6"), status: null },
          { status: "por-registrar" },
          now,
        )
      )?.bank,
    ).toEqual({ status: "por-registrar" });
  });

  it("la CLABE reservada de su dueña (activa sin peyId, D22) nunca entra a la cola de pey", async () => {
    const accounts = await openAccountStore(db, "preview");
    await accounts.touch("plat", "", now);
    const done = await accounts.completeSignup(
      "plat",
      { ...profile, clabe: clabeOf("plat") },
      "c0000000000000000plat",
      now,
      platformBank(now),
    );
    expect(done).toMatchObject({
      status: "activa",
      bank: { status: "activa", updatedAt: now.toISOString() },
    });
    expect(done !== "clabe_taken" && done?.bank).not.toHaveProperty("peyId");
    const banks = await openBankRegistrationStore(db, "preview");
    // Ni ahora ni mucho después (otras cuentas de preview ya se reclamaron).
    for (const at of [now, later(LEASE * 100)]) {
      let claimed = await banks.claimBank(at, LEASE);
      for (let i = 0; i < 10 && claimed; i++) {
        expect(claimed.account.operatorId).not.toBe("plat");
        claimed = await banks.claimBank(at, LEASE);
      }
    }
    expect(
      (await accounts.pendingBanks()).map((a) => a.operatorId),
    ).not.toContain("plat");
  });
});
