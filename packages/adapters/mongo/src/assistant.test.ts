import { randomUUID } from "node:crypto";
import { type AssistantPlan, replacedPlanChain } from "@encorto/application";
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

  it("keeps plan identity: status, approve by id, reject and queued execution", async () => {
    const store = await openAssistantStore(db, {
      businessId: "p",
      mode: "live",
    });
    const t0 = new Date(now.getTime() - 120_000);
    await store.savePlan({ ...plan("first", t0), source: "app" });
    await store.savePlan({
      ...plan("second", now),
      missing: [{ query: "Luis", reason: "no está registrado" }],
    });
    // El plan nuevo reemplaza al anterior: ya no se aprueba por id.
    const first = await store.getPlan("first");
    expect(first?.supersededAt).toBeDefined();
    expect(first?.source).toBe("app");
    expect(
      await store.claimPlanSteps("op", "all", now, { planId: "first" }),
    ).toEqual([]);
    expect((await store.getPlan("second"))?.missing).toEqual([
      { query: "Luis", reason: "no está registrado" },
    ]);
    // Aprobar 2 desde la app: queda aprobado y en cola para el worker.
    const claimed = await store.claimPlanSteps("op", [2, 9], now, {
      planId: "second",
      queue: true,
    });
    expect(claimed.map((s) => s.n)).toEqual([2]);
    const after = await store.getPlan("second");
    expect(after).toMatchObject({
      pending: [1, 3],
      approved: [2],
      queued: [2],
    });
    const run = await store.claimPlanExecution(now);
    expect(run).toMatchObject({ planId: "second", operatorId: "op" });
    expect(run?.steps.map((s) => s.n)).toEqual([2]);
    expect(await store.claimPlanExecution(now)).toBeNull();
    await store.recordPlanResults(
      "op",
      [{ n: 2, state: "done", result: "🧠 Lo recordaré" }],
      "second",
    );
    // El «Sí» de WhatsApp (sin id) aprueba lo que queda y no entra a la cola.
    expect(
      (await store.claimPlanSteps("op", "all", now)).map((s) => s.n),
    ).toEqual([1, 3]);
    await store.recordPlanResults("op", [
      { n: 1, state: "done", result: "ok" },
      { n: 3, state: "failed", result: "⚠️ no" },
    ]);
    const done = await store.getPlan("second");
    expect(done?.approved).toEqual([1, 2, 3]);
    expect(done?.queued).toEqual([]);
    expect(done?.results.map((r) => [r.n, r.state])).toEqual([
      [1, "done"],
      [2, "done"],
      [3, "failed"],
    ]);
    expect(
      (await store.listPlans("op", { status: "done", limit: 10 }, now)).map(
        (p) => p.id,
      ),
    ).toEqual(["second"]);
    expect(
      (await store.listPlans("op", { status: "expired", limit: 10 }, now)).map(
        (p) => p.id,
      ),
    ).toEqual(["first"]);

    // El «No» descarta sin ejecutar; un id equivocado no descarta nada.
    const t2 = new Date(now.getTime() + 1_000);
    await store.savePlan(plan("third", t2));
    expect(await store.rejectPlan("op", t2, { planId: "second" })).toBe(0);
    expect(
      (await store.listPlans("op", { status: "pending", limit: 10 }, t2)).map(
        (p) => p.id,
      ),
    ).toEqual(["third"]);
    expect(await store.rejectPlan("op", t2, { planId: "third" })).toBe(3);
    expect(await store.rejectPlan("op", t2)).toBe(0);
    expect(await store.claimPlanSteps("op", "all", t2)).toEqual([]);
    expect(
      (await store.listPlans("op", { status: "rejected", limit: 10 }, t2)).map(
        (p) => p.id,
      ),
    ).toEqual(["third"]);
    // Página por cursor, más reciente primero; otra operadora no ve nada.
    const page1 = await store.listPlans("op", { limit: 2 }, t2);
    expect(page1.map((p) => p.id)).toEqual(["third", "second"]);
    const last = page1[1];
    if (!last) throw new Error();
    const page2 = await store.listPlans(
      "op",
      { limit: 2, before: { createdAt: last.createdAt, id: last.id } },
      t2,
    );
    expect(page2.map((p) => p.id)).toEqual(["first"]);
    expect(await store.listPlans("op2", { limit: 10 }, t2)).toEqual([]);
  });

  it("lanes: a patient move plan and the operator's plan are both pending and approvable by id", async () => {
    const store = await openAssistantStore(db, {
      businessId: "lanes",
      mode: "live",
    });
    const move = (id: string, chargeId: string, at: Date): AssistantPlan => ({
      id,
      operatorId: "op",
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + 2 * 3_600_000).toISOString(),
      source: "patient",
      steps: [
        {
          n: 1,
          kind: "move",
          chargeId,
          at: "2026-12-16T10:00-06:00",
          summary: "Mover",
        },
      ],
    });
    const t = (ms: number) => new Date(now.getTime() + ms);
    await store.savePlan({ ...plan("mine-1", now), source: "app" });
    await store.savePlan(move("move-a1", "charge-a", t(1_000)));
    await store.savePlan(move("move-b", "charge-b", t(2_000)));
    await store.savePlan(move("move-a2", "charge-a", t(3_000)));
    await store.savePlan(plan("mine-2", t(4_000)));
    const at = t(5_000);
    const pending = (
      await store.listPlans("op", { status: "pending", limit: 10 }, at)
    )
      .map((p) => p.id)
      .sort();
    expect(pending).toEqual(["mine-2", "move-a2", "move-b"]);
    expect((await store.getPlan("mine-1"))?.supersededAt).toBeDefined();
    expect((await store.getPlan("move-a1"))?.supersededAt).toBeDefined();
    // Por id, cualquiera vigente; uno reemplazado no.
    expect(
      await store.claimPlanSteps("op", "all", at, { planId: "move-a1" }),
    ).toEqual([]);
    expect(
      (
        await store.claimPlanSteps("op", "all", at, {
          planId: "move-b",
          queue: true,
        })
      ).map((s) => s.kind),
    ).toEqual(["move"]);
    expect(await store.rejectPlan("op", at, { planId: "move-a2" })).toBe(1);
    // Sin id (el «Sí» de WhatsApp): el vigente más reciente.
    expect((await store.claimPlanSteps("op", [1], at)).map((s) => s.n)).toEqual(
      [1],
    );
    expect((await store.getPlan("mine-2"))?.approved).toEqual([1]);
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
  it("D32: la cadena de correcciones (supersededAt = createdAt) y el cobro de cada paso", async () => {
    const store = await openAssistantStore(db, {
      businessId: "chain",
      mode: "live",
    });
    const at = (min: number) => new Date(now.getTime() + min * 60_000);
    await store.savePlan(plan("a", at(0)));
    await store.claimPlanSteps("op", "all", at(0), { planId: "a" });
    await store.recordPlanResults(
      "op",
      [{ n: 1, state: "done", result: "ok", chargeId: "c-a" }],
      "a",
    );
    await store.savePlan(plan("b", at(1)));
    await store.savePlan(plan("c", at(2)));
    const a = await store.getPlan("a");
    expect(a?.supersededAt).toBe(at(1).toISOString());
    expect(a?.results).toEqual([
      { n: 1, state: "done", result: "ok", chargeId: "c-a" },
    ]);
    expect(
      (await replacedPlanChain(store, "op", "c", at(2))).map((p) => p.id),
    ).toEqual(["b", "a"]);
    // Un plan nuevo una hora después no hereda la cadena.
    await store.savePlan(plan("d", at(62)));
    expect(await replacedPlanChain(store, "op", "d", at(62))).toEqual([]);
  });
});
