import { randomUUID } from "node:crypto";
import type { AssistantPlan } from "@encorto/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MEMORY_LIMIT, openAssistantStore } from "./assistant/store.js";

const uri = process.env.MONGO_AUTH_TEST_URI;
describe.skipIf(!uri)("assistant store against real Mongo", () => {
  let client: MongoClient;
  let db: Db;
  const now = new Date("2026-12-09T15:00:00Z");
  const plan = (id: string, at: Date, operatorId = "op"): AssistantPlan => ({
    id,
    operatorId,
    createdAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + 600_000).toISOString(),
    steps: [1, 2, 3].map((n) => ({
      n,
      kind: "remember",
      subject: "Ana",
      fact: `hecho ${n}`,
      summary: `paso ${n}`,
    })),
  });
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`assistant_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  it("claims each step once, only from the operator's latest unexpired plan", async () => {
    const store = await openAssistantStore(db, {
      businessId: "b",
      mode: "live",
    });
    await store.savePlan(plan("old", new Date(now.getTime() - 60_000)));
    await store.savePlan(plan("new", now));
    await store.savePlan(plan("other", now, "op2"));
    expect((await store.pendingPlan("op", now)).map((s) => s.n)).toEqual([
      1, 2, 3,
    ]);
    const [a, b] = await Promise.all([
      store.claimPlanSteps("op", [2], now),
      store.claimPlanSteps("op", [2], now),
    ]);
    expect([a, b].map((s) => s.map((x) => x.n)).sort()).toEqual([[], [2]]);
    const rest = await store.claimPlanSteps("op", "all", now);
    expect(rest.map((s) => s.n)).toEqual([1, 3]);
    expect(await store.pendingPlan("op", now)).toEqual([]);
    expect(await store.claimPlanSteps("op", "all", now)).toEqual([]);
    // El plan viejo no se reactiva al vaciar el nuevo.
    expect(await store.claimPlanSteps("op", [1], now)).toEqual([]);
    expect(
      await store.claimPlanSteps(
        "op",
        "all",
        new Date(now.getTime() + 600_001),
      ),
    ).toEqual([]);
  });

  it("conversation keeps the last turns of one session and expires", async () => {
    const store = await openAssistantStore(db, {
      businessId: "c",
      mode: "live",
    });
    const turns = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        role: i % 2 ? ("asistente" as const) : ("operadora" as const),
        text: `t${i}`,
      }));
    await store.appendConversation("op", "g1", turns(6), now);
    await store.appendConversation("op", "g1", turns(4), now);
    const kept = await store.conversation("op", "g1", now);
    expect(kept).toHaveLength(8);
    expect(kept.at(-1)?.text).toBe("t3");
    // Otra sesión no ve nada y, al escribir, empieza de cero.
    expect(await store.conversation("op", "g2", now)).toEqual([]);
    await store.appendConversation("op", "g2", turns(2), now);
    expect(await store.conversation("op", "g2", now)).toHaveLength(2);
    expect(await store.conversation("op", "g1", now)).toEqual([]);
    // Media hora sin actividad: vencida.
    const later = new Date(now.getTime() + 30 * 60_000 + 1);
    expect(await store.conversation("op", "g2", later)).toEqual([]);
  });

  it("memory is tenant-scoped, audited on forget and bounded", async () => {
    const live = await openAssistantStore(db, {
      businessId: "m",
      mode: "live",
    });
    const other = await openAssistantStore(db, {
      businessId: "m2",
      mode: "live",
    });
    expect(
      await live.remember(
        { id: "abcdef0123456789", subject: "Ána", fact: "prefiere tardes" },
        "op",
        now,
      ),
    ).toBe("saved");
    expect((await live.recall("ana")).map((f) => f.fact)).toEqual([
      "prefiere tardes",
    ]);
    expect(await other.recall()).toEqual([]);
    expect(await other.forget("abcdef0123456789", "op", now)).toBe(false);
    expect(await live.forget("abcdef0123456789", "op", now)).toBe(true);
    expect(await live.recall()).toEqual([]);
    const doc = await db
      .collection("business_memory")
      .findOne({ id: "abcdef0123456789" });
    expect(doc).toMatchObject({
      status: "forgotten",
      approvedBy: "op",
      forgottenBy: "op",
    });
    expect(doc?.fact).toBeUndefined();
    await db.collection("business_memory").insertMany(
      Array.from({ length: MEMORY_LIMIT }, (_, i) => ({
        _id: `fill-${i}` as unknown as never,
        businessId: "m",
        mode: "live",
        status: "active",
      })),
    );
    expect(
      await live.remember(
        { id: "f".repeat(16), subject: "x", fact: "y" },
        "op",
        now,
      ),
    ).toBe("full");
  });
});
