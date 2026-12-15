import { randomUUID } from "node:crypto";
import {
  type Charge,
  deliverPaymentNotices,
  type NewAppEvent,
} from "@encorto/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openEventOutbox } from "./events/outbox.js";
import { openPaymentStore } from "./payments/store.js";

const uri = process.env.MONGO_AUTH_TEST_URI;
const now = new Date("2026-12-14T18:00:00Z");

const changed = (
  businessId: string,
  chargeId: string,
  operatorId?: string,
): NewAppEvent => ({
  businessId,
  ...(operatorId ? { operatorId } : {}),
  type: "charge.updated",
  data: { chargeId, status: "pending" },
});

describe.skipIf(!uri)("outbox de eventos contra Mongo real", () => {
  let client: MongoClient;
  let db: Db;
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`events_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("seq creciente, filtro por consultorio y operadora, modos separados", async () => {
    const live = await openEventOutbox(db, "live");
    const preview = await openEventOutbox(db, "preview");
    const start = await live.since("b1", "op-1", null, 10);
    const saved = await Promise.all([
      live.publish(changed("b1", "c1", "op-1"), now),
      live.publish(changed("b1", "c2", "op-2"), now),
      live.publish(changed("b2", "c3"), now),
      live.publish(changed("b1", "c4"), now),
    ]);
    expect(new Set(saved.map((e) => e.id)).size).toBe(4);
    await preview.publish(changed("b1", "p1"), now);
    const page = await live.since("b1", "op-1", start.cursor, 10);
    expect(
      page.events.map((e) => (e.data as { chargeId: string }).chargeId),
    ).toEqual(expect.arrayContaining(["c1", "c4"]));
    expect(page.events).toHaveLength(2);
    expect(page.events.map((e) => e.id)).toEqual(
      [...page.events.map((e) => e.id)].sort(),
    );
    expect(JSON.stringify(page.events)).not.toContain("p1");
    // El sondeador lee todos los consultorios.
    const all = await live.tail(start.cursor, 10);
    expect(all.events).toHaveLength(4);
    expect((await live.tail(null, 10)).cursor).toBe(all.cursor);
    // Cursor de otro mundo o vencido: reset.
    expect((await live.since("b1", "op-1", "999999999999", 10)).reset).toBe(
      true,
    );
    expect((await live.since("b1", "op-1", "basura", 10)).reset).toBe(true);
    await db
      .collection("app_events")
      .deleteMany({ mode: "live", seq: { $lte: Number(saved[1]?.id) } });
    expect((await live.since("b1", "op-1", start.cursor, 10)).reset).toBe(true);
  });

  it("claimForPush reclama una sola vez y no reclama lo viejo", async () => {
    const outbox = await openEventOutbox(db, "preview");
    await outbox.claimForPush(now, 100);
    await outbox.publish(
      changed("b9", "old"),
      new Date(now.getTime() - 3_600_000),
    );
    await outbox.publish(changed("b9", "new"), now);
    const [first, second] = await Promise.all([
      outbox.claimForPush(now, 10),
      outbox.claimForPush(now, 10),
    ]);
    const claimed = [...(first ?? []), ...(second ?? [])];
    expect(
      claimed.map((e) => (e.data as { chargeId: string }).chargeId),
    ).toEqual(["new"]);
  });

  it("TTL de 7 días e índice por seq", async () => {
    await openEventOutbox(db, "live");
    const indexes = await db.collection("app_events").indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: { createdAt: 1 },
          expireAfterSeconds: 7 * 24 * 3600,
        }),
        expect.objectContaining({ key: { mode: 1, seq: 1 }, unique: true }),
      ]),
    );
  });
});

describe.skipIf(!uri)("«¡Ya cayó!» pendiente contra Mongo real", () => {
  let client: MongoClient;
  let db: Db;
  const scope = { businessId: "c00000000000000000042", mode: "live" as const };
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`notices_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  const charge = (id: string, over: Partial<Charge> = {}): Charge => ({
    id,
    operatorId: "op-1",
    patient: {
      alias: "Ana",
      phone: "5512345678",
      consent: true,
      reminders: true,
    },
    amountMinor: 65_000,
    concept: "Consulta",
    appointmentAt: now.toISOString(),
    createdAt: now.toISOString(),
    draftExpiresAt: new Date(now.getTime() + 600_000).toISOString(),
    status: "draft",
    attendance: "scheduled",
    ...over,
  });

  it("reclama el verificado y el pendiente sin ninguna sesión de WhatsApp ni Google", async () => {
    const store = await openPaymentStore(db, scope);
    await store.draft(charge("aaaaaaaaaaaaaaa1"));
    await store.approve("aaaaaaaaaaaaaaa1", "op-1", now);
    const approved = await store.get("aaaaaaaaaaaaaaa1");
    expect(approved).not.toBeNull();
    expect(
      await store.settle(
        approved as Charge,
        {
          id: "ev1",
          transactionId: "tx-1",
          amountMinor: 65_000,
          apiKeyId: "k",
          bankAccountId: "b",
          datePaid: now.getTime() / 1000,
        },
        now,
      ),
    ).toBe(true);
    // Sin sesión de WhatsApp: igual se reclama (evento y push siempre).
    const claimed = await store.notification(now);
    expect(claimed?.id).toBe("aaaaaaaaaaaaaaa1");
    expect(claimed?.notification).toBe("sending");
    await store.finishNotification("aaaaaaaaaaaaaaa1", "pending");
    expect(await store.notification(now)).toBeNull();
    // Sin grant en business_auth_requests: el pendiente igual se reclama.
    expect(await db.collection("business_auth_requests").countDocuments()).toBe(
      0,
    );
    const pending = await store.pendingNotification(now);
    expect(pending?.id).toBe("aaaaaaaaaaaaaaa1");
    expect(await store.pendingNotification(now)).toBeNull();
    await store.finishNotification("aaaaaaaaaaaaaaa1", "accepted");
    expect((await store.get("aaaaaaaaaaaaaaa1"))?.notification).toBe(
      "accepted",
    );
  });

  it("operadora solo con sesión por código: payment.verified sale al outbox al verificarse", async () => {
    const store = await openPaymentStore(db, scope);
    const outbox = await openEventOutbox(db, scope.mode);
    // Sesión de la app por código (app_sessions), sin grant de WhatsApp/Google.
    await db.collection("app_sessions").insertOne({
      ...scope,
      operatorId: "op-code",
      kind: "operator",
    });
    const id = "ccccccccccccccc3";
    await store.draft(charge(id, { operatorId: "op-code" }));
    await store.approve(id, "op-code", now);
    const approved = (await store.get(id)) as Charge;
    expect(
      await store.settle(
        approved,
        {
          id: "ev3",
          transactionId: "tx-3",
          amountMinor: 65_000,
          apiKeyId: "k",
          bankAccountId: "b",
          datePaid: now.getTime() / 1000,
        },
        now,
      ),
    ).toBe(true);
    const start = await outbox.since(scope.businessId, "op-code", null, 10);
    await deliverPaymentNotices({
      store,
      now: () => now,
      hasOperator: () => true,
      events: { outbox, businessId: scope.businessId },
    });
    const after = await outbox.since(
      scope.businessId,
      "op-code",
      start.cursor,
      10,
    );
    expect(after.events.map((e) => e.type)).toEqual([
      "charge.updated",
      "payment.verified",
    ]);
    expect((await store.get(id))?.notification).toBe("accepted");
  });

  it("un cobro sin verificar nunca se reclama", async () => {
    const store = await openPaymentStore(db, scope);
    await db.collection("payment_charges").insertOne({
      _id: JSON.stringify([scope.businessId, scope.mode, "bbbbbbbbbbbbbbb2"]),
      ...scope,
      ...charge("bbbbbbbbbbbbbbb2", { status: "pending" }),
      notification: "queued",
    } as never);
    expect(await store.notification(now)).toBeNull();
  });
});
