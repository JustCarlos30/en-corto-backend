import { randomUUID } from "node:crypto";
import type { AccountProfile, Charge } from "@encorto/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountProfileWriter } from "./accounts/profile.js";
import { openAccountStore } from "./accounts/store.js";
import {
  openPatientDirectory,
  openPaymentHistory,
} from "./payments/directory.js";
import { openPaymentStore } from "./payments/store.js";

const uri = process.env.MONGO_AUTH_TEST_URI;
const now = new Date("2026-12-14T18:00:00Z");
const A = { businessId: "c00000000000000000001", mode: "live" as const };
const B = { businessId: "c00000000000000000002", mode: "live" as const };

const patient = (alias: string, phone: string, consent = true) => ({
  alias,
  phone,
  consent,
  reminders: consent,
});

const charge = (id: string, over: Partial<Charge> = {}): Charge => ({
  id,
  operatorId: "op-1",
  patient: patient("Ana López", "5512345678"),
  amountMinor: 50_000,
  concept: "Consulta",
  appointmentAt: "2026-12-15T10:00:00-06:00",
  createdAt: now.toISOString(),
  draftExpiresAt: now.toISOString(),
  status: "pending",
  attendance: "scheduled",
  ...over,
});

describe.skipIf(!uri)("stores de la API v1 contra Mongo real", () => {
  let client: MongoClient;
  let db: Db;
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`v1res_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("pacientes con id opaco, búsqueda y cursor sin cruzar consultorios", async () => {
    const store = await openPaymentStore(db, A);
    const other = await openPaymentStore(db, B);
    await store.savePatient(patient("Ana López", "5512345678"), "op-1", now);
    await store.savePatient(patient("Beto", "5511112222"), "op-1", now);
    await store.savePatient(
      patient("Carla Lizbeth", "5533334444"),
      "op-1",
      now,
    );
    await other.savePatient(patient("Ana Otra", "5599990000"), "op-2", now);
    // Paciente guardado antes del id opaco: se le asigna uno al listar.
    await db.collection("payment_patients").insertOne({
      _id: "legacy" as never,
      ...A,
      ...patient("Daniel", "5544445555"),
      aliasKey: "daniel",
      operatorId: "op-1",
      updatedAt: now,
    });
    const directory = await openPatientDirectory(db, A);
    const first = await directory.page({ limit: 2 });
    expect(first?.items.map((p) => p.alias)).toEqual(["Ana López", "Beto"]);
    for (const p of first?.items ?? []) {
      expect(p.id).toMatch(/^[0-9a-f]{24}$/);
      expect(p.id).not.toContain(p.phone);
    }
    const second = await directory.page({
      limit: 2,
      after: first?.next ?? "",
    });
    expect(second?.items.map((p) => p.alias)).toEqual([
      "Carla Lizbeth",
      "Daniel",
    ]);
    expect(second?.next).toBeNull();
    // El id no cambia al volver a guardar (corrección desde el panel).
    const ana = first?.items[0];
    await store.savePatient(
      patient("Ana López", "5512345678", false),
      "op-1",
      now,
    );
    expect(await directory.byId(ana?.id ?? "")).toMatchObject({
      id: ana?.id,
      consent: false,
    });
    expect(
      (await directory.page({ q: "carla", limit: 10 }))?.items.map(
        (p) => p.alias,
      ),
    ).toEqual(["Carla Lizbeth"]);
    expect(
      (await directory.page({ q: "+52 55 1111 2222", limit: 10 }))?.items.map(
        (p) => p.alias,
      ),
    ).toEqual(["Beto"]);
    expect(
      (await directory.page({ q: "3333", limit: 10 }))?.items.map(
        (p) => p.alias,
      ),
    ).toEqual(["Carla Lizbeth"]);
    expect(await directory.page({ q: "otra", limit: 10 })).toEqual({
      items: [],
      next: null,
    });
    // Un id de otro consultorio no existe aquí.
    const foreign = (
      await (
        await openPatientDirectory(db, B)
      ).page({
        limit: 1,
      })
    )?.items[0];
    expect(await directory.byId(foreign?.id ?? "")).toBeNull();
    expect(
      await directory.page({ limit: 1, after: foreign?.id ?? "" }),
    ).toBeNull();
  });

  it("historial del paciente y solo pagos verificados con cursor", async () => {
    const store = await openPaymentStore(db, A);
    await store.draft(
      charge("aaaaaaaaaaaaaaa1", {
        status: "verified",
        verifiedAt: "2026-12-14T17:00:00.000Z",
        evidence: {
          sha256: "f".repeat(64),
          cdaSha256: "e".repeat(64),
          checkedAt: "2026-12-14T17:05:00.000Z",
        },
      }),
    );
    await store.draft(
      charge("aaaaaaaaaaaaaaa2", {
        status: "verified",
        verifiedAt: "2026-12-14T17:00:00.000Z",
        attendance: "missed",
      }),
    );
    await store.draft(
      charge("aaaaaaaaaaaaaaa3", {
        status: "verified",
        verifiedAt: "2026-12-10T12:00:00.000Z",
      }),
    );
    // Pendiente con verifiedAt colado: no cuenta sin `verified`.
    await store.draft(
      charge("aaaaaaaaaaaaaaa4", { verifiedAt: "2026-12-14T17:30:00.000Z" }),
    );
    await (await openPaymentStore(db, B)).draft(
      charge("bbbbbbbbbbbbbbb1", {
        status: "verified",
        verifiedAt: "2026-12-14T17:10:00.000Z",
      }),
    );
    const directory = await openPatientDirectory(db, A);
    const history = await directory.history("5512345678", 50);
    expect(history.charges).toHaveLength(4);
    expect(history.charges[0]).not.toHaveProperty("_id");
    expect(history.verifiedPayments).toBe(3);
    expect(history.missed).toBe(1);

    const payments = await openPaymentHistory(db, A);
    const all = await payments.verified({ limit: 10 });
    expect(all.map((p) => p.chargeId)).toEqual([
      "aaaaaaaaaaaaaaa2",
      "aaaaaaaaaaaaaaa1",
      "aaaaaaaaaaaaaaa3",
    ]);
    expect(all[1]?.evidence).toEqual({
      sha256: "f".repeat(64),
      checkedAt: "2026-12-14T17:05:00.000Z",
    });
    const next = await payments.verified({
      limit: 10,
      before: {
        verifiedAt: "2026-12-14T17:00:00.000Z",
        chargeId: "aaaaaaaaaaaaaaa2",
      },
    });
    expect(next.map((p) => p.chargeId)).toEqual([
      "aaaaaaaaaaaaaaa1",
      "aaaaaaaaaaaaaaa3",
    ]);
    const range = await payments.verified({
      from: "2026-12-14T06:00:00.000Z",
      to: "2026-12-15T06:00:00.000Z",
      limit: 10,
    });
    expect(range.map((p) => p.chargeId)).toEqual([
      "aaaaaaaaaaaaaaa2",
      "aaaaaaaaaaaaaaa1",
    ]);
  });

  it("PATCH del perfil: reinicia el banco y no pisa cambios concurrentes", async () => {
    const accounts = await openAccountStore(db, "live");
    const profile: AccountProfile = {
      name: "Ana",
      clinic: "Nutri Ana",
      priceMinor: 65_000,
      depositMinor: 0,
      clabe: "002010077777777771",
      holder: "Ana López",
    };
    await accounts.touch("p1", "5215511112222", now);
    await accounts.completeSignup("p1", profile, A.businessId, now);
    await accounts.setBank("p1", { status: "activa", peyId: "pey-1" });
    const writer = accountProfileWriter(db, "live", accounts.get);
    const priced = await writer.updateProfile(
      "p1",
      profile,
      { ...profile, priceMinor: 70_000 },
      false,
      now,
    );
    expect(priced).toMatchObject({
      profile: { priceMinor: 70_000 },
      bank: { status: "activa", peyId: "pey-1" },
    });
    const next = {
      ...profile,
      priceMinor: 70_000,
      clabe: "012180015555555550",
    };
    const moved = await writer.updateProfile("p1", profile, next, true, now);
    expect(moved !== "clabe_taken" && moved?.bank).toEqual({
      status: "por-registrar",
      peyId: "pey-1",
    });
    // Con la CLABE vieja como esperada ya no escribe.
    expect(
      await writer.updateProfile("p1", profile, profile, true, now),
    ).toBeNull();
    expect(
      await accountProfileWriter(db, "preview", accounts.get).updateProfile(
        "p1",
        next,
        next,
        false,
        now,
      ),
    ).toBeNull();
  });
});
