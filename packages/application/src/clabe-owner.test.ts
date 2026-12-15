import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountProfile,
  type AccountStore,
  type AppProfileStore,
  appMe,
  CLABE_TAKEN_MESSAGE,
  clabeCheckDigit,
  clabeSha256,
  clabeVerdict,
  confirmSignup,
  receivingBankAccount,
  retryBankRegistration,
  updateAppProfile,
  validClabe,
} from "./index.js";

// D22: una CLABE, una cuenta activa, y la CLABE reservada de la plataforma.
const now = new Date("2026-12-15T12:00:00Z");
/** CLABE sintética válida (dígito verificador calculado). */
const clabe = (first17: string) => `${first17}${clabeCheckDigit(first17)}`;
const FREE = clabe("01218000000000011");
const USED = clabe("01218000000000022");
const RESERVED = clabe("01218000000000033");
const platform = { sha256: clabeSha256(RESERVED) };

const profileWith = (c: string): AccountProfile => ({
  name: "Ana",
  clinic: "Nutri Ana",
  priceMinor: 65_000,
  depositMinor: 0,
  clabe: c,
  holder: "Ana López",
});

/** Cuentas en memoria con las reglas de Mongo (solo las activas apartan CLABE). */
function store(seed: Account[]) {
  const rows = new Map(seed.map((a) => [a.operatorId, structuredClone(a)]));
  const clabeInUse = vi.fn(async (c: string, id: string) =>
    [...rows.values()].some(
      (r) =>
        r.operatorId !== id && r.status === "activa" && r.profile?.clabe === c,
    ),
  );
  const accounts = {
    get: vi.fn(async (id: string) => structuredClone(rows.get(id) ?? null)),
    clabeInUse,
    completeSignup: vi.fn<AccountStore["completeSignup"]>(
      async (id, profile, businessId, _now, bank) => {
        const row = rows.get(id);
        if (row?.status !== "prospecto") return null;
        const next: Account = {
          ...row,
          status: "activa",
          businessId,
          profile,
          bank: bank ?? { status: "por-registrar" },
        };
        delete next.draft;
        rows.set(id, next);
        return structuredClone(next);
      },
    ),
    updateProfile: vi.fn<AppProfileStore["updateProfile"]>(
      async (id, _expected, profile, resetBank) => {
        const row = rows.get(id);
        if (!row) return null;
        row.profile = profile;
        if (typeof resetBank === "object") row.bank = resetBank;
        else if (resetBank) row.bank = { status: "por-registrar" };
        return structuredClone(row);
      },
    ),
  };
  return { rows, accounts: accounts as typeof accounts & AccountStore };
}

const active = (id: string, c: string, extra: Partial<Account> = {}) =>
  ({
    operatorId: id,
    phone: "",
    status: "activa",
    businessId: `c${id.padEnd(20, "0")}`,
    profile: profileWith(c),
    bank: { status: "activa", peyId: "01JBAVWE4NS5TGXHWGMX3KH23Q" },
    createdAt: now.toISOString(),
    ...extra,
  }) satisfies Account;

const prospect = (id: string, c: string, extra: Partial<Account> = {}) =>
  ({
    operatorId: id,
    phone: "",
    status: "prospecto",
    draft: profileWith(c),
    createdAt: now.toISOString(),
    ...extra,
  }) satisfies Account;

describe("una CLABE, una cuenta (D22)", () => {
  it("las CLABEs de prueba son válidas y el hash es SHA-256 hex", () => {
    for (const c of [FREE, USED, RESERVED]) expect(validClabe(c)).toBe(true);
    expect(platform.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(clabeSha256(RESERVED)).not.toBe(clabeSha256(FREE));
  });

  it("clabeVerdict: libre, ocupada, reservada para su dueña o no", async () => {
    const { accounts } = store([active("otra", USED)]);
    const me = { operatorId: "yo" };
    const owner = { operatorId: "yo", platformClabeOwner: true as const };
    expect(await clabeVerdict(accounts, me, FREE, platform)).toBe("ok");
    expect(await clabeVerdict(accounts, me, USED, platform)).toBe("taken");
    expect(await clabeVerdict(accounts, me, RESERVED, platform)).toBe("taken");
    expect(await clabeVerdict(accounts, owner, RESERVED, platform)).toBe(
      "platform",
    );
    // Sin PLATFORM_CLABE_SHA256 es una CLABE como cualquier otra.
    expect(await clabeVerdict(accounts, me, RESERVED, undefined)).toBe("ok");
    expect(await clabeVerdict(accounts, owner, RESERVED, undefined)).toBe("ok");
    // Ni la dueña la toma si otra cuenta activa ya la tiene.
    const taken = store([active("otra", RESERVED)]).accounts;
    expect(await clabeVerdict(taken, owner, RESERVED, platform)).toBe("taken");
  });

  it("signup/confirm rechaza una CLABE de otra cuenta activa sin activar nada", async () => {
    const { accounts, rows } = store([
      active("otra", USED),
      prospect("p1", USED),
    ]);
    expect(await confirmSignup(accounts, "p1", now, platform)).toBe(
      "clabe_taken",
    );
    expect(accounts.completeSignup).not.toHaveBeenCalled();
    expect(rows.get("p1")?.status).toBe("prospecto");
    expect(CLABE_TAKEN_MESSAGE).toBe(
      "Esa CLABE ya está registrada en otra cuenta. Si es tuya, escríbenos.",
    );
  });

  it("un borrador no aparta la CLABE: gana quien activa primero", async () => {
    const { accounts } = store([prospect("p1", FREE), prospect("p2", FREE)]);
    const first = await confirmSignup(accounts, "p1", now);
    expect(first).toMatchObject({
      status: "activa",
      bank: { status: "por-registrar" },
    });
    expect(await confirmSignup(accounts, "p2", now)).toBe("clabe_taken");
  });

  it("sin configuración: la CLABE reservada es normal y va a pey", async () => {
    const { accounts } = store([prospect("p1", RESERVED)]);
    expect(await confirmSignup(accounts, "p1", now)).toMatchObject({
      bank: { status: "por-registrar" },
    });
    expect(accounts.completeSignup.mock.calls[0]?.[4]).toBeUndefined();
  });

  it("la CLABE reservada: la dueña queda activa sin pey; otra cuenta recibe lo mismo que una ocupada", async () => {
    const { accounts } = store([
      prospect("intrusa", RESERVED),
      prospect("duena", RESERVED, { platformClabeOwner: true }),
    ]);
    expect(await confirmSignup(accounts, "intrusa", now, platform)).toBe(
      "clabe_taken",
    );
    const owner = await confirmSignup(accounts, "duena", now, platform);
    if (!owner || owner === "clabe_taken") throw new Error("sin alta");
    expect(owner.bank).toEqual({
      status: "activa",
      updatedAt: now.toISOString(),
    });
    // Sin peyId propio: sus cobros van a la cuenta de la plataforma.
    expect(receivingBankAccount(owner)).toBeUndefined();
    const me = appMe(
      { operatorId: "duena", businessId: owner.businessId ?? "", phone: "" },
      owner,
    );
    expect(me.bank).toMatchObject({
      status: "activa",
      message: "Tu CLABE está activa: los cobros CoDi te llegan directo.",
      canRetry: false,
    });
    // Ya activa: el reintento no la manda a pey.
    const retry = await retryBankRegistration(
      { get: accounts.get, retryBank: vi.fn() },
      "duena",
      now,
    );
    expect(retry).toMatchObject({ status: "not_retryable" });
  });

  it("PATCH /me: CLABE ocupada o reservada → clabe_taken sin escribir; la misma CLABE no se revisa", async () => {
    const { accounts } = store([active("otra", USED), active("yo", FREE)]);
    expect(
      await updateAppProfile(accounts, "yo", { clabe: USED }, now, platform),
    ).toBe("clabe_taken");
    expect(
      await updateAppProfile(
        accounts,
        "yo",
        { clabe: RESERVED },
        now,
        platform,
      ),
    ).toBe("clabe_taken");
    expect(accounts.updateProfile).not.toHaveBeenCalled();
    // Cambiar otro dato no revisa la CLABE que ya tiene.
    accounts.clabeInUse.mockClear();
    expect(
      await updateAppProfile(
        accounts,
        "yo",
        { priceMinor: 70_000 },
        now,
        platform,
      ),
    ).toMatchObject({ account: { profile: { priceMinor: 70_000 } } });
    expect(accounts.clabeInUse).not.toHaveBeenCalled();
    // CLABE nueva y libre: vuelve a registrarse en pey.
    expect(
      await updateAppProfile(
        accounts,
        "yo",
        { clabe: clabe("01218000000000044") },
        now,
        platform,
      ),
    ).toMatchObject({ account: { bank: { status: "por-registrar" } } });
    expect(accounts.updateProfile.mock.lastCall?.[3]).toBe(true);
  });

  it("PATCH /me de la dueña a la CLABE reservada: activa sin pey, también si luego cambia el titular", async () => {
    const { accounts } = store([
      active("duena", FREE, { platformClabeOwner: true }),
    ]);
    const moved = await updateAppProfile(
      accounts,
      "duena",
      { clabe: RESERVED },
      now,
      platform,
    );
    // `bank` completo: sin el peyId de la CLABE anterior.
    expect(moved).toMatchObject({
      account: { bank: { status: "activa", updatedAt: now.toISOString() } },
    });
    if (typeof moved !== "object" || !("account" in moved))
      throw new Error("sin cambio");
    expect(moved.account.bank).not.toHaveProperty("peyId");
    await updateAppProfile(
      accounts,
      "duena",
      { holder: "Ana María López" },
      now,
      platform,
    );
    expect(accounts.updateProfile.mock.lastCall?.[3]).toEqual({
      status: "activa",
      updatedAt: now.toISOString(),
    });
  });

  it("el índice único gana la carrera: el store responde clabe_taken y el caso de uso lo pasa tal cual", async () => {
    const { accounts } = store([active("yo", FREE)]);
    accounts.updateProfile.mockResolvedValueOnce("clabe_taken");
    expect(
      await updateAppProfile(
        accounts,
        "yo",
        { clabe: clabe("01218000000000055") },
        now,
      ),
    ).toBe("clabe_taken");
    const race = store([prospect("p1", FREE)]).accounts;
    race.completeSignup.mockResolvedValueOnce("clabe_taken");
    expect(await confirmSignup(race, "p1", now)).toBe("clabe_taken");
  });
});
