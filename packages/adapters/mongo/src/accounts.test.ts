import { randomUUID } from "node:crypto";
import {
  type AccountProfile,
  clabeCheckDigit,
  clabeSha256,
  confirmSignup,
  NEW_PROSPECTS_DAILY,
  PROSPECT_DAILY_MESSAGES,
  updateAppProfile,
} from "@encorto/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountProfileWriter } from "./accounts/profile.js";
import {
  ACTIVE_CLABE_INDEX,
  ensureActiveClabeIndex,
  openAccountStore,
} from "./accounts/store.js";

/** CLABE sintética válida (D22: cada prueba usa la suya). */
const clabe = (first17: string) => `${first17}${clabeCheckDigit(first17)}`;

const profile: AccountProfile = {
  name: "Ana",
  clinic: "Nutri Ana",
  priceMinor: 65_000,
  depositMinor: 20_000,
  clabe: "002010077777777771",
  holder: "Ana López",
};

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("account store against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-10T15:00:00Z");
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`accounts_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("crea el prospecto y lo frena al pasar el tope diario", async () => {
    const accounts = await openAccountStore(db, "live");
    expect(await accounts.touch("p1", "5215511112222", now)).toBe("ok");
    for (let i = 1; i < PROSPECT_DAILY_MESSAGES; i++)
      await accounts.touch("p1", "5215511112222", now);
    expect(await accounts.touch("p1", "5215511112222", now)).toBe("limit");
    // Al día siguiente vuelve a contar desde cero.
    const tomorrow = new Date(now.getTime() + 86_400_000);
    expect(await accounts.touch("p1", "5215511112222", tomorrow)).toBe("ok");
    expect((await accounts.get("p1"))?.status).toBe("prospecto");
  });

  it("el borrador se activa una sola vez, separa modos y se borra", async () => {
    const accounts = await openAccountStore(db, "live");
    const preview = await openAccountStore(db, "preview");
    await accounts.touch("p2", "5215522223333", now);
    await accounts.saveDraft("p2", profile);
    expect((await accounts.get("p2"))?.draft).toEqual(profile);
    expect(
      await preview.completeSignup("p2", profile, "c00000000000000000001", now),
    ).toBeNull();
    const done = await accounts.completeSignup(
      "p2",
      profile,
      "c00000000000000000002",
      now,
    );
    expect(done).toMatchObject({
      operatorId: "p2",
      status: "activa",
      businessId: "c00000000000000000002",
      channel: "en-corto",
      bank: { status: "por-registrar" },
    });
    expect(done).not.toHaveProperty("draft");
    expect(
      await accounts.completeSignup(
        "p2",
        profile,
        "c00000000000000000003",
        now,
      ),
    ).toBeNull();
    expect((await accounts.active()).map((a) => a.operatorId)).toContain("p2");
    expect((await accounts.pendingBanks()).map((a) => a.operatorId)).toContain(
      "p2",
    );
    // Una cuenta activa ya no tiene tope de mensajes.
    expect(await accounts.touch("p2", "5215522223333", now)).toBe("ok");
  });

  it("setDeposit cambia solo el anticipo de una cuenta activa (D27)", async () => {
    const accounts = await openAccountStore(db, "live");
    const preview = await openAccountStore(db, "preview");
    const own = { ...profile, clabe: clabe("00201007777777700") };
    // Prospecto: no se toca.
    await accounts.touch("p9", "5215599990000", now);
    expect(
      await accounts.setDeposit?.(
        "p9",
        { depositMinor: 0, depositPercent: 30 },
        now,
      ),
    ).toBe(false);
    await accounts.completeSignup("p9", own, "c00000000000000000099", now);
    expect(
      await preview.setDeposit?.(
        "p9",
        { depositMinor: 0, depositPercent: 30 },
        now,
      ),
    ).toBe(false);
    expect(
      await accounts.setDeposit?.(
        "p9",
        { depositMinor: 0, depositPercent: 30 },
        now,
      ),
    ).toBe(true);
    expect((await accounts.get("p9"))?.profile).toEqual({
      ...own,
      depositMinor: 0,
      depositPercent: 30,
    });
    // Un PATCH de la app después sigue validando con el perfil nuevo.
    const writer = accountProfileWriter(db, "live", (id) => accounts.get(id));
    const patched = await updateAppProfile(
      { ...accounts, ...writer },
      "p9",
      { depositMinor: 10_000 },
      now,
    );
    expect(patched).toMatchObject({
      account: { profile: { depositMinor: 10_000 } },
    });
    const after = (await accounts.get("p9"))?.profile;
    expect(after?.depositPercent ?? 0).toBe(0);
  });

  it("D30: oferta del aviso una sola vez y ajuste aparte del perfil", async () => {
    const accounts = await openAccountStore(db, "live");
    const own = { ...profile, clabe: clabe("00201007777777730") };
    // Prospecto: ni oferta ni ajuste.
    await accounts.touch("p30", "5215599990030", now);
    expect(await accounts.claimUnconfirmedOffer?.("p30", now)).toBe(false);
    expect(await accounts.setUnconfirmedAlert?.("p30", 2, now)).toBe(false);
    await accounts.completeSignup("p30", own, "c00000000000000000030", now);
    expect((await accounts.get("p30"))?.settings).toBeUndefined();
    expect(await accounts.claimUnconfirmedOffer?.("p30", now)).toBe(true);
    expect(await accounts.claimUnconfirmedOffer?.("p30", now)).toBe(false);
    expect((await accounts.get("p30"))?.settings).toEqual({
      unconfirmedOfferAt: now.toISOString(),
    });
    expect(await accounts.setUnconfirmedAlert?.("p30", 3, now)).toBe(true);
    // Un PATCH del perfil no borra el ajuste (escrituras separadas).
    const writer = accountProfileWriter(db, "live", (id) => accounts.get(id));
    const patched = await updateAppProfile(
      { ...accounts, ...writer },
      "p30",
      { name: "Ana María" },
      now,
    );
    expect(patched).toMatchObject({
      account: {
        profile: { name: "Ana María" },
        settings: { unconfirmedAlertHours: 3 },
      },
    });
    // Solo el ajuste por PATCH: el perfil no cambia.
    const only = await updateAppProfile(
      { ...accounts, ...writer },
      "p30",
      { unconfirmedAlertHours: 0 },
      now,
    );
    expect(only).toMatchObject({
      account: {
        profile: { name: "Ana María" },
        settings: { unconfirmedAlertHours: 0 },
      },
    });
    // Ya decidió: otra cuenta igual nunca recibe la oferta tras decidir.
    await accounts.touch("p31", "5215599990031", now);
    await accounts.completeSignup(
      "p31",
      { ...profile, clabe: clabe("00201007777777731") },
      "c00000000000000000031",
      now,
    );
    await accounts.setUnconfirmedAlert?.("p31", 1, now);
    expect(await accounts.claimUnconfirmedOffer?.("p31", now)).toBe(false);
  });

  it("tope global de prospectos nuevos por día", async () => {
    const accounts = await openAccountStore(db, "preview");
    const day = new Date("2026-12-11T10:00:00Z");
    await db
      .collection<{ _id: string; count: number }>("accounts_daily")
      .insertOne({ _id: "preview:2026-12-11", count: NEW_PROSPECTS_DAILY });
    expect(await accounts.touch("nuevo", "5215533334444", day)).toBe("limit");
    expect(await accounts.get("nuevo")).toBeNull();
  });

  it("D36: el gasto de la demo se suma atómico, por modo y sin crear cuentas", async () => {
    const accounts = await openAccountStore(db, "live");
    const preview = await openAccountStore(db, "preview");
    expect(await accounts.touch("demo1", "5215511119999", now)).toBe("ok");
    expect(await accounts.get("demo1")).not.toHaveProperty("demoSpendMicros");
    // Sumas concurrentes: ninguna se pierde.
    await Promise.all(
      Array.from({ length: 10 }, () =>
        accounts.addDemoSpend?.("demo1", 20_000, now),
      ),
    );
    const after = await accounts.addDemoSpend?.("demo1", 1_234.4, now);
    expect(after?.demoSpendMicros).toBe(201_234);
    expect((await accounts.get("demo1"))?.demoSpendMicros).toBe(201_234);
    // Sin cuenta (operadora fija) u otro modo: no se crea nada.
    expect(await accounts.addDemoSpend?.("fija", 5_000, now)).toBeNull();
    expect(await accounts.get("fija")).toBeNull();
    expect(await preview.addDemoSpend?.("demo1", 5_000, now)).toBeNull();
    // Montos inválidos no escriben.
    expect(await accounts.addDemoSpend?.("demo1", 0, now)).toBeNull();
    expect(await accounts.addDemoSpend?.("demo1", -5, now)).toBeNull();
    expect((await accounts.get("demo1"))?.demoSpendMicros).toBe(201_234);
  });

  describe("una CLABE, una cuenta (D22)", () => {
    it("dos «Sí» simultáneos con la misma CLABE: activa uno, el otro clabe_taken", async () => {
      const accounts = await openAccountStore(db, "live");
      const shared = clabe("01218000000001001");
      const ids = ["race-a", "race-b", "race-c", "race-d"];
      for (const id of ids) {
        await accounts.touch(id, "", now);
        await accounts.saveDraft(id, { ...profile, clabe: shared });
      }
      // Por el caso de uso: ambas revisiones previas pueden pasar a la vez.
      const viaUseCase = await Promise.all(
        ids.slice(0, 2).map((id) => confirmSignup(accounts, id, now)),
      );
      expect(viaUseCase.filter((r) => r === "clabe_taken")).toHaveLength(1);
      expect(
        viaUseCase.filter((r) => r !== null && r !== "clabe_taken"),
      ).toHaveLength(1);
      // Directo al store (sin revisión previa): lo frena el índice único.
      const direct = await Promise.all(
        ids
          .slice(2)
          .map((id, i) =>
            accounts.completeSignup(
              id,
              { ...profile, clabe: shared },
              `c0000000000000000000${i}`,
              now,
            ),
          ),
      );
      expect(direct).toEqual(["clabe_taken", "clabe_taken"]);
      const holders = (await accounts.active()).filter(
        (a) => a.profile?.clabe === shared,
      );
      expect(holders).toHaveLength(1);
      // Los perdedores siguen en alta con su borrador.
      for (const id of ids.filter((i) => i !== holders[0]?.operatorId))
        expect(await accounts.get(id)).toMatchObject({
          status: "prospecto",
          draft: { clabe: shared },
        });
    });

    it("un borrador no aparta la CLABE; clabeInUse ignora la propia, prospectos y otro modo", async () => {
      const accounts = await openAccountStore(db, "live");
      const preview = await openAccountStore(db, "preview");
      const c = clabe("01218000000001002");
      await accounts.touch("draft-only", "", now);
      await accounts.saveDraft("draft-only", { ...profile, clabe: c });
      expect(await accounts.clabeInUse(c, "nadie")).toBe(false);
      await accounts.touch("holder", "", now);
      expect(
        await accounts.completeSignup(
          "holder",
          { ...profile, clabe: c },
          "c00000000000000000010",
          now,
        ),
      ).toMatchObject({ status: "activa" });
      expect(await accounts.clabeInUse(c, "holder")).toBe(false);
      expect(await accounts.clabeInUse(c, "draft-only")).toBe(true);
      expect(await preview.clabeInUse(c, "otra")).toBe(false);
      // En preview la misma CLABE sí se puede activar (el índice es por modo).
      await preview.touch("holder-preview", "", now);
      expect(
        await preview.completeSignup(
          "holder-preview",
          { ...profile, clabe: c },
          "c00000000000000000011",
          now,
        ),
      ).toMatchObject({ status: "activa" });
    });

    it("PATCH /me a una CLABE de otra cuenta: clabe_taken (caso de uso y, sin él, el índice)", async () => {
      const accounts = await openAccountStore(db, "live");
      const writer = accountProfileWriter(db, "live", accounts.get);
      const store = { ...accounts, ...writer };
      const mine = clabe("01218000000001003");
      const theirs = clabe("01218000000001004");
      for (const [id, c] of [
        ["patch-me", mine],
        ["patch-other", theirs],
      ] as const) {
        await accounts.touch(id, "", now);
        await accounts.completeSignup(
          id,
          { ...profile, clabe: c },
          `c${id.padEnd(20, "0")}`,
          now,
        );
      }
      expect(
        await updateAppProfile(store, "patch-me", { clabe: theirs }, now),
      ).toBe("clabe_taken");
      expect(
        await writer.updateProfile(
          "patch-me",
          { clabe: mine, holder: profile.holder },
          { ...profile, clabe: theirs },
          true,
          now,
        ),
      ).toBe("clabe_taken");
      expect((await accounts.get("patch-me"))?.profile?.clabe).toBe(mine);
    });

    it("la CLABE reservada: el indicador de dueña lo pone el login y el PATCH de la dueña queda activa sin pey", async () => {
      const accounts = await openAccountStore(db, "live");
      const writer = accountProfileWriter(db, "live", accounts.get);
      const store = { ...accounts, ...writer };
      const reserved = clabe("01218000000001005");
      const platform = { sha256: clabeSha256(reserved) };
      await accounts.touch("owner", "", now);
      await accounts.completeSignup(
        "owner",
        { ...profile, clabe: clabe("01218000000001006") },
        "c0000000000000000owner",
        now,
      );
      await accounts.setBank("owner", { status: "activa", peyId: "pey-old" });
      expect(
        await updateAppProfile(
          store,
          "owner",
          { clabe: reserved },
          now,
          platform,
        ),
      ).toBe("clabe_taken");
      await accounts.setPlatformClabeOwner("owner", true);
      expect(await accounts.get("owner")).toMatchObject({
        platformClabeOwner: true,
      });
      const moved = await updateAppProfile(
        store,
        "owner",
        { clabe: reserved },
        now,
        platform,
      );
      expect(moved).toMatchObject({
        account: { profile: { clabe: reserved } },
      });
      expect((await accounts.get("owner"))?.bank).toEqual({
        status: "activa",
        updatedAt: now.toISOString(),
      });
      await accounts.setPlatformClabeOwner("owner", false);
      expect(await accounts.get("owner")).not.toHaveProperty(
        "platformClabeOwner",
      );
    });

    it("el índice es único y parcial; con CLABEs ya repetidas no tumba el arranque", async () => {
      const indexes = await db.collection("accounts").indexes();
      expect(indexes.find((i) => i.name === ACTIVE_CLABE_INDEX)).toMatchObject({
        unique: true,
        key: { mode: 1, "profile.clabe": 1 },
        partialFilterExpression: {
          status: "activa",
          "profile.clabe": { $type: "string" },
        },
      });
      const dirty = db.collection<{
        _id: string;
        mode: "live";
        status: "activa";
        profile: { clabe: string };
      }>(`accounts_dup_${randomUUID().slice(0, 8)}`);
      const dup = clabe("01218000000001007");
      await dirty.insertMany([
        { _id: "x", mode: "live", status: "activa", profile: { clabe: dup } },
        { _id: "y", mode: "live", status: "activa", profile: { clabe: dup } },
      ]);
      const lines: string[] = [];
      await ensureActiveClabeIndex(
        dirty as unknown as Parameters<typeof ensureActiveClabeIndex>[0],
        (line) => lines.push(line),
      );
      expect(lines).toHaveLength(1);
      // Sin CLABE ni datos en el log.
      expect(lines[0]).not.toContain(dup);
    });
  });
});
