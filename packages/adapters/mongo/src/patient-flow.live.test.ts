import type { Charge } from "@encorto/application";
import { afterAll, describe, expect, it } from "vitest";
import { connectTemplateStore } from "./index.js";

// Contra un Mongo real (MONGO_TEST_URI, réplica). Sin él se salta.
const uri = process.env.MONGO_TEST_URI;
const now = new Date("2026-12-10T18:00:00Z");
const business = "c0123456789abcdef0123";

describe.skipIf(!uri)("patient flow store (live Mongo)", async () => {
  const mongo = uri
    ? await connectTemplateStore(uri, {
        businessId: "platform",
        mode: "preview",
      })
    : undefined;
  afterAll(() => mongo?.close());
  const store = async () => mongo?.forBusiness(business).openPaymentStore();
  const draft = (id: string, phone = "5512345678"): Charge => ({
    id,
    operatorId: "op",
    patient: { alias: "Valeria", phone, consent: true, reminders: true },
    amountMinor: 55000,
    totalMinor: 55000,
    depositMinor: 20000,
    concept: "Consulta",
    appointmentAt: "2026-12-11T17:00-06:00",
    createdAt: now.toISOString(),
    draftExpiresAt: new Date(now.getTime() + 600_000).toISOString(),
    status: "draft",
    attendance: "scheduled",
  });

  it("offers, advances with CAS, starts the payment once and finds the owner", async () => {
    const s = await store();
    if (!s || !mongo) throw new Error();
    const id = `a${Date.now().toString(16).padStart(15, "0")}`.slice(0, 16);
    await s.draft(draft(id));
    expect(await s.offer(id, "otra", now)).toBeNull();
    const offered = await s.offer(id, "op", now);
    expect(offered?.status).toBe("offered");
    expect(await mongo.patientOwner("5512345678")).toBe(business);
    expect((await s.activeFlow("5512345678"))?.id).toBe(id);
    expect(await s.advanceFlow(id, "codi", { step: "method" }, now)).toBe(
      false,
    );
    expect(
      await s.advanceFlow(
        id,
        "offer",
        { step: "codi", amountMinor: 20000 },
        now,
      ),
    ).toBe(true);
    expect(await s.startPayment(id, now)).toBeNull();
    await s.advanceFlow(id, "codi", { step: "waiting", payMethod: "qr" }, now);
    const sending = await s.startPayment(id, now);
    expect(sending).toMatchObject({
      status: "sending",
      amountMinor: 20000,
      payMethod: "qr",
    });
    expect(await s.startPayment(id, now)).toBeNull();
    await s.creationResult(id, { status: "accepted", qrId: "35a13c183a" }, now);
    const pending = await s.get(id);
    expect(pending).toMatchObject({ status: "pending", codiId: "35a13c183a" });
    expect(pending?.transactionId).toBeUndefined();
    // El pago QR se encuentra por chargeId aunque no haya transactionId.
    expect(
      (
        await s.findEventCharge({
          id: "e",
          transactionId: "01M3QR8H0RH0XBCKYYD242YXNV",
          amountMinor: 20000,
          apiKeyId: "",
          bankAccountId: "",
          datePaid: 1,
          chargeId: id,
        })
      )?.id,
    ).toBe(id);
  });

  it("reschedule goes back to the offer if unpaid; BAJA withdraws consent", async () => {
    const s = await store();
    if (!s || !mongo) throw new Error();
    const id = `b${Date.now().toString(16).padStart(15, "0")}`.slice(0, 16);
    await s.draft(draft(id, "5500000001"));
    await s.offer(id, "op", now);
    await s.advanceFlow(
      id,
      "offer",
      { step: "reschedule", slots: ["2026-12-12T10:00-06:00"] },
      now,
    );
    expect(await s.reschedule(id, "2026-12-12T10:00-06:00", now)).toBeNull();
    expect(await s.movingFlows(now)).toEqual([]);
    await s.advanceFlow(id, "reschedule", { step: "moving" }, now);
    expect((await s.movingFlows(now)).map((c) => c.id)).toEqual([id]);
    const moved = await s.reschedule(id, "2026-12-12T10:00-06:00", now);
    expect(moved).toMatchObject({
      appointmentAt: "2026-12-12T10:00-06:00",
      flow: { step: "offer", reminded: false },
    });
    expect(moved?.flow?.slots).toBeUndefined();
    await s.savePatient(draft(id, "5500000001").patient, "op", now);
    await mongo.optOutEverywhere("5500000001", now);
    // BAJA solo retira el permiso; el worker cierra la conversación.
    expect((await s.patients("5500000001"))[0]?.consent).toBe(false);
  });

  it("moveByOperator: only the date and the flow step change, never the charge (D17)", async () => {
    const s = await store();
    if (!s || !mongo) throw new Error();
    const at = "2026-12-20T12:00:00-06:00";
    const seq = Date.now().toString(16).padStart(12, "0").slice(-12);
    const seed = async (
      tag: string,
      extra: Partial<Charge>,
    ): Promise<string> => {
      const id = `${tag}${seq}`.padEnd(16, "0").slice(0, 16);
      await s.draft({ ...draft(id, "5500000002"), ...extra });
      return id;
    };
    const flow = (step: NonNullable<Charge["flow"]>["step"], more = {}) => ({
      flow: { step, updatedAt: now.toISOString(), ...more },
    });
    const cases: [string, Partial<Charge>, string | undefined][] = [
      // Pagada y confirmada: vuelve a esperar el recordatorio de la fecha nueva.
      [
        "c1",
        {
          status: "verified",
          ...flow("closed", { confirmed: "yes", reminded: true }),
        },
        "paid",
      ],
      // Pagada que pidió cambio: el cambio lo resolvió la operadora.
      [
        "c2",
        {
          status: "verified",
          ...flow("moving", { confirmed: "reschedule", reminded: true }),
        },
        "paid",
      ],
      // Pagada sin comprobante aún: el worker lo manda con la fecha nueva.
      ["c3", { status: "verified", ...flow("waiting") }, "waiting"],
      // Pagada cerrada por BAJA: no se reabre la conversación.
      ["c4", { status: "verified", ...flow("closed") }, "closed"],
      // Oferta sin pagar: conserva la oferta (o el paso en que iba).
      ["c5", { status: "offered", ...flow("codi") }, "codi"],
      [
        "c6",
        {
          status: "offered",
          ...flow("reschedule", { slots: ["2026-12-12T10:00-06:00"] }),
        },
        "offer",
      ],
      // Cobro emitido: sigue esperando el mismo pago.
      [
        "c7",
        {
          status: "pending",
          transactionId: "01M3QR8H0RH0XBCKYYD242YXNV",
          codiId: "codi-1",
          ...flow("waiting"),
        },
        "waiting",
      ],
      ["c8", { status: "expired", ...flow("handoff") }, "waiting"],
      // Sin flujo de cita: solo la fecha.
      ["c9", { status: "pending" }, undefined],
    ];
    for (const [tag, extra, step] of cases) {
      const id = await seed(tag, extra);
      const moved = await s.moveByOperator(id, "op", at, now);
      expect(moved, tag).toMatchObject({
        appointmentAt: at,
        status: extra.status,
        attendance: "scheduled",
        amountMinor: 55000,
      });
      expect(moved?.transactionId, tag).toBe(extra.transactionId);
      expect(moved?.codiId, tag).toBe(extra.codiId);
      expect(moved?.flow?.step, tag).toBe(step);
      if (step) {
        expect(moved?.flow?.reminded, tag).toBe(false);
        expect(moved?.flow?.slots, tag).toBeUndefined();
        expect(moved?.flow?.confirmed, tag).toBeUndefined();
      } else expect(moved?.flow, tag).toBeUndefined();
    }
    // Lo que no se mueve: queda igual.
    for (const [tag, extra, operator] of [
      ["d1", { status: "draft" }, "op"],
      ["d2", { status: "sending", ...flow("waiting") }, "op"],
      ["d3", { status: "unknown", ...flow("waiting") }, "op"],
      ["d4", { status: "cancelled", attendance: "cancelled" }, "op"],
      ["d5", { status: "verified", attendance: "attended" }, "op"],
      ["d6", { status: "verified", ...flow("paid") }, "otra"],
    ] as const) {
      const id = await seed(tag, extra as Partial<Charge>);
      expect(await s.moveByOperator(id, operator, at, now), tag).toBeNull();
      expect((await s.get(id))?.appointmentAt, tag).toBe(
        "2026-12-11T17:00-06:00",
      );
    }
    // El recordatorio del día anterior usa la fecha nueva.
    const reminded = await seed("e1", {
      status: "verified",
      ...flow("closed", { confirmed: "yes", reminded: true }),
    });
    await s.moveByOperator(reminded, "op", at, now);
    const dayBefore = new Date(Date.parse(at) - 20 * 3_600_000);
    expect((await s.confirmations(dayBefore)).map((c) => c.id)).toContain(
      reminded,
    );
    expect(await s.claimConfirmation(reminded, dayBefore)).toBe(true);
  });

  it("the inbox deduplicates and hands each message out once", async () => {
    if (!mongo) throw new Error();
    const inbox = await mongo.openPatientInbox();
    const id = `m${Date.now()}`;
    const message = {
      id,
      businessId: business,
      phone: "5512345678",
      input: { kind: "button" as const, id: "pac_pagar" },
    };
    expect(await inbox.enqueue(message, now)).toBe("queued");
    expect(await inbox.enqueue(message, now)).toBe("duplicate");
    const claimed = await inbox.claim(now);
    expect(claimed).toMatchObject({
      id,
      input: { kind: "button", id: "pac_pagar" },
    });
    await inbox.finish(id, now);
    expect(await inbox.claim(now)).toBeNull();
  });

  it("D24: invitación pendiente una sola vez, cancelar cierra el flujo y un pago real cuenta", async () => {
    const s = await store();
    if (!s || !mongo) throw new Error();
    const id = `d${Date.now().toString(16).padStart(15, "0")}`.slice(0, 16);
    const phone = "5512340024";
    await s.draft({
      ...draft(id, phone),
      appointmentAt: "2026-12-11T17:00-06:00",
    });
    // Un borrador no se marca: solo `offered` en el paso `offer`.
    expect(await s.markOfferPending(id, true, now)).toBe(false);
    await s.offer(id, "op", now);
    expect(await s.markOfferPending(id, true, now)).toBe(true);
    expect((await s.pendingOffers(now)).map((c) => c.id)).toContain(id);
    // Una cita que ya pasó no sale.
    expect(
      (await s.pendingOffers(new Date("2026-12-12T00:00:00Z"))).map(
        (c) => c.id,
      ),
    ).not.toContain(id);
    // Desmarcar es el reclamo: solo una vez.
    expect(await s.markOfferPending(id, false, now)).toBe(true);
    expect(await s.markOfferPending(id, false, now)).toBe(false);
    // advanceFlow quita la marca.
    await s.markOfferPending(id, true, now);
    await s.advanceFlow(id, "offer", { step: "amount" }, now);
    expect((await s.get(id))?.flow?.offerPending).toBeUndefined();
    await s.advanceFlow(id, "amount", { step: "offer" }, now);
    await s.markOfferPending(id, true, now);
    // Cancelar: otra operadora no; la dueña sí, y el flujo se cierra.
    expect(await s.cancel(id, "otra")).toBe(false);
    expect(await s.cancel(id, "op")).toBe(true);
    const cancelled = await s.get(id);
    expect(cancelled).toMatchObject({
      status: "cancelled",
      attendance: "cancelled",
      flow: { step: "closed" },
    });
    expect(cancelled?.flow?.offerPending).toBeUndefined();
    expect(await s.cancel(id, "op")).toBe(false);
    expect((await s.activeFlow(phone))?.id).not.toBe(id);
    // Un borrador sin flujo se cancela sin crear `flow`.
    const plain = `e${Date.now().toString(16).padStart(15, "0")}`.slice(0, 16);
    await s.draft(draft(plain, phone));
    expect(await s.cancel(plain, "op")).toBe(true);
    expect((await s.get(plain))?.flow).toBeUndefined();
    // Pendiente en pey y cancelado: si de verdad se paga, se registra.
    const paid = `f${Date.now().toString(16).padStart(15, "0")}`.slice(0, 16);
    await s.draft(draft(paid, phone));
    await s.approve(paid, "op", now);
    await s.creationResult(
      paid,
      { status: "accepted", transactionId: "tx-d24", codiId: "c" },
      now,
    );
    expect(await s.cancel(paid, "op")).toBe(true);
    const event = {
      id: "e-d24",
      transactionId: "tx-d24",
      amountMinor: 55000,
      apiKeyId: "",
      bankAccountId: "",
      datePaid: 1,
    };
    const before = await s.get(paid);
    if (!before) throw new Error();
    expect(
      await s.settle(before, { ...event, transactionId: "otro" }, now),
    ).toBe(false);
    expect(await s.settle(before, event, now)).toBe(true);
    expect((await s.get(paid))?.status).toBe("verified");
  });
});
