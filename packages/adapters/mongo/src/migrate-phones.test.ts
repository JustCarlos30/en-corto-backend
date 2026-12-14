// Prueba de scripts/migrate-phones.mjs (migración única antes de API_V1=on).
// Contra un Mongo real en replica set; sin MONGO_TEST_URI se salta la parte
// de Mongo. Siembra documentos con el operatorId viejo (sobre `521…`) en cada
// colección afectada y revisa dry-run, apply, segunda corrida y colisión.
import { randomUUID } from "node:crypto";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openAccountStore } from "./accounts/store.js";

/** Documento sembrado con `_id` de texto y campos libres. */
type Loose = { _id: string; [field: string]: unknown };

type Report = {
  mode: string;
  phones: { phone: string; status: string; documents: number }[];
  collections: Record<
    string,
    {
      matched: number;
      wouldChange?: number;
      changed?: number;
      idChanges: number;
      skippedCollision: number;
      errors: number;
      fields?: Record<string, number>;
      legacyPhoneFields?: Record<string, number>;
    }
  >;
  collisions: { phone: string; legacyDocuments: unknown[] }[];
  env: {
    BUSINESS_OPERATOR_PHONES: {
      legacy: number;
      normalizedMasked: string;
      duplicatesAfterNormalizing: number;
    };
  };
  totals: {
    documents: number;
    changed: number;
    skipped: number;
    errors: number;
  };
  warnings: string[];
};
type Script = {
  operatorIdFor: (b: string, p: string, phone: string) => string;
  maskText: (t: string) => string;
  normalizeOperatorPhones: (raw: string) => {
    normalized: string[];
    legacy: number;
    duplicates: number;
  };
  migratePhones: (options: Record<string, unknown>) => Promise<Report>;
};

const scriptPath = new URL(
  "../../../../scripts/migrate-phones.mjs",
  import.meta.url,
).href;
const load = async () => (await import(scriptPath)) as Script;

const BUSINESS = "plataforma";
const PHONE_NUMBER_ID = "123456789";
// Números ficticios (555): una cuenta, una operadora fija y una colisión.
const ACCOUNT = "5215550001111";
const FIXED = "5215550002222";
const CLASH = "5215550003333";
const local = (p: string) => p.slice(3);

describe("migrate-phones (sin Mongo)", () => {
  it("normaliza BUSINESS_OPERATOR_PHONES y detecta duplicados", async () => {
    const { normalizeOperatorPhones } = await load();
    const r = normalizeOperatorPhones(
      "+5215550002222, 525550004444,15551234567",
    );
    expect(r.normalized).toEqual([
      "525550002222",
      "525550004444",
      "15551234567",
    ]);
    expect(r.legacy).toBe(1);
    expect(r.duplicates).toBe(0);
    expect(
      normalizeOperatorPhones("5215550002222,525550002222").duplicates,
    ).toBe(1);
  });

  it("enmascara teléfonos e ids", async () => {
    const { maskText, operatorIdFor } = await load();
    const id = operatorIdFor(BUSINESS, PHONE_NUMBER_ID, FIXED);
    const text = maskText(`live:${id} tel ${FIXED}`);
    expect(text).not.toContain(FIXED);
    expect(text).not.toContain(id);
    expect(text).toContain("***2222");
  });

  it("calcula el mismo id que operatorDirectory (forma canónica)", async () => {
    const { operatorIdFor } = await load();
    // Valor fijo: sha256 de ["kapso.business.operator.v1", b, p, phone].
    expect(operatorIdFor("b", "1", "525550001111")).toMatch(/^[0-9a-f]{64}$/);
    expect(operatorIdFor("b", "1", "525550001111")).not.toBe(
      operatorIdFor("b", "1", "5215550001111"),
    );
  });
});

const uri = process.env.MONGO_TEST_URI;

describe.skipIf(!uri)("migrate-phones contra Mongo real", () => {
  let client: MongoClient;
  let db: Db;
  let script: Script;
  const ids = (phone: string) => ({
    old: script.operatorIdFor(BUSINESS, PHONE_NUMBER_ID, phone),
    new: script.operatorIdFor(BUSINESS, PHONE_NUMBER_ID, `52${local(phone)}`),
  });
  const run = (apply: boolean) =>
    script.migratePhones({
      client,
      db,
      businessId: BUSINESS,
      phoneNumberId: PHONE_NUMBER_ID,
      operatorPhones: `+${FIXED}`,
      apply,
    });
  const snapshot = async () => {
    const out: Record<string, unknown[]> = {};
    for (const { name } of await db.listCollections().toArray())
      out[name] = await db.collection(name).find({}).sort({ _id: 1 }).toArray();
    return JSON.stringify(out);
  };

  beforeAll(async () => {
    script = await load();
    client = await MongoClient.connect(uri as string);
    db = client.db(`migrate_phones_${randomUUID().slice(0, 8)}`);
    const now = new Date();
    const acc = ids(ACCOUNT);
    const fixed = ids(FIXED);
    const clash = ids(CLASH);
    const scope = { businessId: BUSINESS, mode: "live" };
    const key = (id: string) => JSON.stringify([BUSINESS, "live", id]);

    await db.collection<Loose>("accounts").insertMany([
      {
        _id: acc.old,
        mode: "live",
        phone: ACCOUNT,
        status: "activa",
        businessId: "cabc",
        createdAt: now,
        updatedAt: now,
      },
      // Colisión: el mismo teléfono ya tiene cuenta con el id nuevo.
      {
        _id: clash.old,
        mode: "live",
        phone: CLASH,
        status: "prospecto",
        createdAt: now,
        updatedAt: now,
      },
      {
        _id: clash.new,
        mode: "live",
        phone: `52${local(CLASH)}`,
        status: "prospecto",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.collection<Loose>("business_auth_requests").insertMany([
      {
        _id: randomUUID(),
        ...scope,
        operatorId: fixed.old,
        status: "active",
        minute: 1,
        webIdentity: "w1",
      },
      {
        _id: randomUUID(),
        ...scope,
        operatorId: clash.old,
        status: "active",
        minute: 2,
      },
    ]);
    await db.collection<Loose>("web_identities").insertOne({
      _id: randomUUID(),
      ...scope,
      sub: "google-sub",
      email: "a***@gmail.com",
      operatorId: acc.old,
      status: "active",
    });
    await db.collection<Loose>("web_login_requests").insertOne({
      _id: key(`link:${randomUUID()}`),
      ...scope,
      kind: "link",
      operatorId: fixed.old,
    });
    await db.collection<Loose>("operator_chat_commands").insertOne({
      _id: key("msg-1"),
      ...scope,
      operatorId: fixed.old,
      status: "done",
    });
    await db.collection<Loose>("payment_patients").insertOne({
      _id: key("5550009999"),
      ...scope,
      alias: "Paciente",
      phone: "5550009999",
      operatorId: fixed.old,
      aliasKey: "paciente",
    });
    await db.collection<Loose>("payment_charges").insertOne({
      _id: key("ch1"),
      ...scope,
      id: "ch1",
      operatorId: acc.old,
      patient: { alias: "Paciente", phone: "5550009999" },
    });
    await db.collection<Loose>("app_sessions").insertOne({
      _id: randomUUID(),
      mode: "live",
      operatorId: acc.old,
      phone: local(ACCOUNT),
      accessHash: "a".repeat(64),
    });
    await db.collection<Loose>("app_devices").insertOne({
      _id: randomUUID(),
      mode: "live",
      businessId: "cabc",
      operatorId: acc.old,
    });
    await db.collection<Loose>("app_notification_preferences").insertOne({
      _id: `live:${acc.old}`,
      operatorId: acc.old,
      payments: true,
    });
    await db.collection<Loose>("assistant_plans").insertOne({
      _id: key("plan1"),
      ...scope,
      operatorId: fixed.old,
    });
    await db.collection<Loose>("assistant_conversations").insertOne({
      _id: key(`chat:${fixed.old}`),
      ...scope,
      operatorId: fixed.old,
      turns: [],
    });
    await db.collection<Loose>("business_memory").insertOne({
      _id: key("m1"),
      ...scope,
      status: "forgotten",
      forgottenBy: fixed.old,
    });
    await db.collection("chat_messages").insertOne({
      _id: new ObjectId(),
      ...scope,
      operatorId: acc.old,
      text: "hola",
    });
    await db
      .collection("app_events")
      .insertOne({ ...scope, operatorId: acc.old, seq: 1 });
    await db.collection<Loose>("oauth_requests").insertOne({
      _id: key("request:t1"),
      ...scope,
      operatorId: fixed.old,
    });
    await db.collection<Loose>("app_charge_requests").insertOne({
      _id: randomUUID(),
      ...scope,
      operatorId: acc.old,
      openKey: JSON.stringify(["cancel", "ch1", acc.old]),
    });
    await db.collection<Loose>("template_jobs").insertOne({
      _id: "job1",
      ...scope,
      operatorId: fixed.old,
    });
    // Un mapa con el id como llave.
    await db.collection<Loose>("misc_maps").insertOne({
      _id: "map1",
      byOperator: { [fixed.old]: 1 },
    });
  }, 30_000);

  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("dry-run no cambia nada y reporta lo que cambiaría", async () => {
    const before = await snapshot();
    const report = await run(false);
    expect(await snapshot()).toBe(before);
    expect(report.mode).toBe("dry-run");
    expect(report.collections.accounts?.wouldChange).toBe(1);
    expect(report.collections.accounts?.idChanges).toBe(1);
    expect(report.collections.accounts?.skippedCollision).toBe(1);
    expect(report.collections.accounts?.legacyPhoneFields?.phone).toBe(2);
    for (const name of [
      "web_identities",
      "web_login_requests",
      "operator_chat_commands",
      "payment_patients",
      "payment_charges",
      "app_sessions",
      "app_devices",
      "app_notification_preferences",
      "assistant_plans",
      "assistant_conversations",
      "business_memory",
      "chat_messages",
      "app_events",
      "oauth_requests",
      "app_charge_requests",
      "template_jobs",
      "misc_maps",
    ])
      expect(report.collections[name]?.wouldChange, name).toBe(1);
    expect(report.collections.business_auth_requests?.wouldChange).toBe(1);
    expect(report.collections.business_auth_requests?.skippedCollision).toBe(1);
    expect(report.collisions).toHaveLength(1);
    expect(report.collisions[0]?.phone).toBe("***3333");
    expect(report.env.BUSINESS_OPERATOR_PHONES.legacy).toBe(1);
    expect(report.env.BUSINESS_OPERATOR_PHONES.normalizedMasked).toBe(
      "52***2222",
    );
    // Nunca teléfonos completos ni ids completos en el reporte.
    const text = JSON.stringify(report);
    for (const p of [ACCOUNT, FIXED, CLASH, local(ACCOUNT)])
      expect(text).not.toContain(p);
    expect(text).not.toContain(ids(ACCOUNT).old);
  });

  it("apply migra, salta la colisión y deja la cuenta legible", async () => {
    const report = await run(true);
    expect(report.totals.errors).toBe(0);
    expect(report.totals.changed).toBe(19);
    expect(report.totals.skipped).toBe(2);
    expect(report.collisions).toHaveLength(1);

    const acc = ids(ACCOUNT);
    const fixed = ids(FIXED);
    const clash = ids(CLASH);
    const accounts = db.collection<Loose>("accounts");
    expect(await accounts.findOne({ _id: acc.old })).toBeNull();
    const store = await openAccountStore(db, "live");
    const account = await store.get(acc.new);
    expect(account?.status).toBe("activa");
    expect(account?.phone).toBe(ACCOUNT); // el número de WhatsApp no cambia
    // La colisión queda intacta.
    expect(
      await accounts.countDocuments({ _id: { $in: [clash.old, clash.new] } }),
    ).toBe(2);
    expect(
      await db
        .collection("business_auth_requests")
        .countDocuments({ operatorId: clash.old }),
    ).toBe(1);

    expect(
      await db
        .collection<Loose>("app_notification_preferences")
        .findOne({ _id: `live:${acc.new}` }),
    ).toMatchObject({ operatorId: acc.new });
    const conv = await db
      .collection<Loose>("assistant_conversations")
      .findOne({ operatorId: fixed.new });
    expect(conv?._id).toBe(
      JSON.stringify([BUSINESS, "live", `chat:${fixed.new}`]),
    );
    expect(
      await db
        .collection("business_memory")
        .findOne({ forgottenBy: fixed.new }),
    ).not.toBeNull();
    expect(
      await db
        .collection("misc_maps")
        .findOne({ [`byOperator.${fixed.new}`]: 1 }),
    ).not.toBeNull();
    const session = await db.collection("app_sessions").findOne({});
    expect(session?.accessHash).toBe("a".repeat(64));
    expect(session?.operatorId).toBe(acc.new);

    // Ningún id viejo (fuera de la colisión) en toda la base.
    const all = await snapshot();
    expect(all).not.toContain(acc.old);
    expect(all).not.toContain(fixed.old);
  });

  it("es idempotente: la segunda corrida no cambia nada", async () => {
    const before = await snapshot();
    const report = await run(true);
    expect(await snapshot()).toBe(before);
    expect(report.totals.changed).toBe(0);
    expect(report.totals.errors).toBe(0);
    expect(report.collisions).toHaveLength(1);
    const statuses = Object.fromEntries(
      report.phones.map((p) => [p.phone, p.status]),
    );
    expect(statuses).toEqual({
      "***1111": "migrado",
      "***2222": "migrado",
      "***3333": "colision",
    });
  });
});
