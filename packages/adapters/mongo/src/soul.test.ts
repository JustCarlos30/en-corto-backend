import { randomUUID } from "node:crypto";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openBusinessSoul } from "./assistant/soul.js";

// Alma del equipo (business_soul, D18) contra Mongo real.
const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("business_soul against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-14T18:00:00.000Z");
  const soul = {
    voice: "formal" as const,
    treatment: "usted" as const,
    introduction: "Consultorio de la Dra. Ana",
    rules: "No agendo domingos\nPido anticipo de 200",
  };
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`soul_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("abrir no crea índices ni colección; guarda y reemplaza por consultorio y modo", async () => {
    const a = await openBusinessSoul(db, { businessId: "b1", mode: "live" });
    expect(await a.get()).toBeNull();
    expect(
      await db.listCollections({ name: "business_soul" }).toArray(),
    ).toEqual([]);

    expect(await a.save(soul, "op-1", now)).toEqual({
      ...soul,
      updatedAt: now.toISOString(),
      updatedBy: "op-1",
    });
    const later = new Date(now.getTime() + 60_000);
    await a.save({ ...soul, voice: "directa", rules: "" }, "op-2", later);
    expect(await a.get()).toEqual({
      ...soul,
      voice: "directa",
      rules: "",
      updatedAt: later.toISOString(),
      updatedBy: "op-2",
    });
    // Un documento por consultorio y modo; solo el índice de _id.
    expect(await db.collection("business_soul").countDocuments()).toBe(1);
    expect(
      (await db.collection("business_soul").indexes()).map((i) => i.name),
    ).toEqual(["_id_"]);

    // Otro consultorio u otro modo no la ven.
    for (const scope of [
      { businessId: "b2", mode: "live" as const },
      { businessId: "b1", mode: "preview" as const },
    ])
      expect(await (await openBusinessSoul(db, scope)).get()).toBeNull();
  });

  it("un documento que no cumple el contrato no se devuelve", async () => {
    const scope = { businessId: "b3", mode: "live" as const };
    await db
      .collection<{ _id: string; [key: string]: unknown }>("business_soul")
      .insertOne({
        _id: JSON.stringify([scope.businessId, scope.mode]),
        ...scope,
        ...soul,
        voice: "gritona",
        updatedAt: now,
        updatedBy: "op-1",
      });
    expect(await (await openBusinessSoul(db, scope)).get()).toBeNull();
  });
});
