import { randomUUID } from "node:crypto";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPatientInbox, openPatientWindow } from "./patient-inbox.js";

// Ventana de WhatsApp (pasos `Mensaje`): último mensaje entrante por
// consultorio y teléfono. Mongo real o se salta.
const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("patient window against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`window_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("devuelve el último mensaje del teléfono en ese consultorio y modo", async () => {
    const inbox = await openPatientInbox(db, "preview");
    const input = { kind: "text" as const, text: "hola" };
    const at = (h: number) => new Date(Date.UTC(2026, 11, 14, h));
    await inbox.enqueue(
      { id: "m1", businessId: "b1", phone: "5512345678", input },
      at(10),
    );
    await inbox.enqueue(
      { id: "m2", businessId: "b1", phone: "5512345678", input },
      at(12),
    );
    await inbox.enqueue(
      { id: "m3", businessId: "b2", phone: "5512345678", input },
      at(15),
    );
    const window = await openPatientWindow(db, "preview", "b1");
    expect(await window.lastInbound("5512345678")).toEqual(at(12));
    expect(await window.lastInbound("5500000000")).toBeNull();
    expect(await window.lastInbound("nope")).toBeNull();
    const live = await openPatientWindow(db, "live", "b1");
    expect(await live.lastInbound("5512345678")).toBeNull();
  });
});
