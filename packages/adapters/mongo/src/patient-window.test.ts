import { randomUUID } from "node:crypto";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectTemplateStore } from "./index.js";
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

  it("un «Hola» sin cita abierta abre la ventana, sin texto y sin que el worker lo atienda", async () => {
    // Otro modo: la prueba anterior deja mensajes en cola en preview.
    const inbox = await openPatientInbox(db, "live");
    const at = new Date(Date.UTC(2026, 11, 14, 16));
    const hola = { id: "hola-1", businessId: "b3", phone: "5598765432" };
    expect(await inbox.recordInbound(hola, at)).toBe("recorded");
    // Kapso reintenta la entrega: no se duplica.
    expect(await inbox.recordInbound(hola, at)).toBe("duplicate");
    const window = await openPatientWindow(db, "live", "b3");
    expect(await window.lastInbound("5598765432")).toEqual(at);
    // Ya atendido: el worker no lo reclama ni le contesta.
    expect(await inbox.claim(new Date(at.getTime() + 300_000))).toBeNull();
    // Solo quién y cuándo: nada del texto del mensaje.
    const doc = await db
      .collection("patient_inbox")
      .findOne({ id: "hola-1" }, { projection: { _id: 0 } });
    expect(doc).toEqual({
      id: "hola-1",
      businessId: "b3",
      phone: "5598765432",
      mode: "live",
      status: "done",
      receivedAt: at,
    });
  });

  it("D28: el wamid se toma una sola vez (ventana) o se borra al atender (flujo)", async () => {
    // Base propia: las otras pruebas dejan mensajes en este modo.
    const own = client.db(`read_${randomUUID().slice(0, 8)}`);
    try {
      const inbox = await openPatientInbox(own, "live");
      const at = new Date(Date.UTC(2026, 11, 14, 16));
      const later = (ms: number) => new Date(at.getTime() + ms);
      const wamid = "wamid.TEST0000000000";
      const hola = {
        id: "hola-r",
        businessId: "b4",
        phone: "5598765433",
        waMessageId: wamid,
      };
      expect(await inbox.recordInbound(hola, at)).toBe("recorded");
      // Kapso reintenta la entrega: un solo registro, un solo acuse.
      expect(await inbox.recordInbound(hola, at)).toBe("duplicate");
      expect(await inbox.claimReadReceipt?.(later(1_000))).toEqual({
        businessId: "b4",
        phone: "5598765433",
        waMessageId: wamid,
      });
      expect(await inbox.claimReadReceipt?.(later(2_000))).toBeNull();
      // Uno viejo (más de 10 min) ya no sirve.
      await inbox.recordInbound(
        { ...hola, id: "hola-viejo", waMessageId: "wamid.TEST0000000001" },
        later(-11 * 60_000),
      );
      expect(await inbox.claimReadReceipt?.(later(2_000))).toBeNull();
      // Del flujo: el worker lo recibe al reclamarlo y al terminar se borra;
      // nunca lo toma también claimReadReceipt.
      const input = { kind: "text" as const, text: "hola" };
      await inbox.enqueue(
        {
          id: "flujo-r",
          businessId: "b4",
          phone: "5598765433",
          input,
          waMessageId: "wamid.TEST0000000002",
        },
        later(3_000),
      );
      expect(await inbox.claimReadReceipt?.(later(4_000))).toBeNull();
      const claimed = await inbox.claim(later(4_000));
      expect(claimed).toMatchObject({
        id: "flujo-r",
        waMessageId: "wamid.TEST0000000002",
      });
      await inbox.finish("flujo-r", later(5_000));
      expect(await inbox.claimReadReceipt?.(later(6_000))).toBeNull();
      const doc = await own
        .collection("patient_inbox")
        .findOne({ id: "flujo-r" });
      expect(doc?.waMessageId).toBeUndefined();
      expect(doc?.status).toBe("done");
    } finally {
      await own.dropDatabase();
    }
  });

  it("patientBusiness: el consultorio con la ficha más reciente del teléfono, con o sin permiso", async () => {
    const mongo = await connectTemplateStore(uri as string, {
      businessId: "platform",
      mode: "preview",
    });
    try {
      const phone = `55${Date.now().toString().slice(-8)}`;
      const a = "c0123456789abcdef0a01";
      const b = "c0123456789abcdef0b02";
      const t = (h: number) => new Date(Date.UTC(2026, 11, 14, h));
      expect(await mongo.patientBusiness(phone)).toBeUndefined();
      const storeA = await mongo.forBusiness(a).openPaymentStore();
      const storeB = await mongo.forBusiness(b).openPaymentStore();
      await storeA.savePatient(
        { alias: "Ana", phone, consent: true, reminders: true },
        "op-a",
        t(9),
      );
      expect(await mongo.patientBusiness(phone)).toBe(a);
      // Sin permiso (o tras la BAJA) su mensaje igual abre la ventana.
      await storeB.savePatient(
        { alias: "Ana", phone, consent: false, reminders: false },
        "op-b",
        t(11),
      );
      expect(await mongo.patientBusiness(phone)).toBe(b);
      // Sin cita abierta no hay dueño del flujo de cita.
      expect(await mongo.patientOwner(phone)).toBeUndefined();
      expect(await mongo.patientBusiness("nope")).toBeUndefined();
    } finally {
      await mongo.close();
    }
  });
});
