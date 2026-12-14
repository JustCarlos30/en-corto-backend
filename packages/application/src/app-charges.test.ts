import { describe, expect, it } from "vitest";
import {
  type Charge,
  appAgenda,
  appPatientId,
  cancelAppCharge,
  decodeChargeCursor,
  listAppCharges,
  memoryEventOutbox,
  memoryPayments,
  toAppCharge,
  validDay,
} from "./index.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
const SECRET = "s".repeat(32);
const patientId = (phone: string) => appPatientId(SECRET, "biz-1", phone);

const charge = (
  id: string,
  appointmentAt: string,
  extra: Partial<Charge> = {},
): Charge => ({
  id,
  operatorId: "op-1",
  patient: {
    alias: "Ana",
    phone: "5512345678",
    consent: true,
    reminders: true,
  },
  amountMinor: 65000,
  concept: "Consulta",
  appointmentAt,
  createdAt: NOW.toISOString(),
  draftExpiresAt: new Date(NOW.getTime() + 600_000).toISOString(),
  status: "draft",
  attendance: "scheduled",
  ...extra,
});

describe("cobros para la app", () => {
  it("nunca expone el teléfono completo ni datos de pey; verifiedAt solo pagado", () => {
    const out = toAppCharge(
      charge("a000000000000001", "2026-12-15T10:00:00-06:00", {
        status: "pending",
        payPhone: "5599999999",
        transactionId: "tx",
        verifiedAt: "2026-12-14T18:00:00.000Z",
      }),
      patientId,
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain("5512345678");
    expect(text).not.toContain("5599999999");
    expect(text).not.toContain("tx");
    expect(out.patient).toEqual({
      id: patientId("5512345678"),
      alias: "Ana",
      phoneLast4: "5678",
    });
    expect(out.verifiedAt).toBeUndefined();
    expect(
      toAppCharge(
        charge("a000000000000001", "2026-12-15T10:00:00-06:00", {
          status: "verified",
          verifiedAt: "2026-12-14T18:00:00.000Z",
        }),
        patientId,
      ).verifiedAt,
    ).toBe("2026-12-14T18:00:00.000Z");
    // Id opaco: depende del secreto y del consultorio.
    expect(patientId("5512345678")).toMatch(/^[0-9a-f]{16}$/);
    expect(appPatientId(SECRET, "biz-2", "5512345678")).not.toBe(
      patientId("5512345678"),
    );
  });

  it("lista por rango y estado, más reciente primero, con cursor", async () => {
    const store = memoryPayments(
      [],
      [
        charge("a000000000000001", "2026-12-13T10:00:00-06:00"),
        charge("a000000000000002", "2026-12-14T10:00:00-06:00", {
          status: "verified",
        }),
        charge("a000000000000003", "2026-12-14T10:00:00-06:00"),
        charge("a000000000000004", "2026-12-16T10:00:00-06:00"),
      ],
    );
    const first = await listAppCharges({
      store,
      patientId,
      from: "2026-12-13",
      to: "2026-12-14",
      limit: 2,
    });
    expect(first.items.map((c) => c.id)).toEqual([
      "a000000000000002",
      "a000000000000003",
    ]);
    const after = decodeChargeCursor(first.nextCursor ?? "");
    expect(after).toEqual({
      appointmentAt: "2026-12-14T10:00:00-06:00",
      id: "a000000000000003",
    });
    const second = await listAppCharges({
      store,
      patientId,
      from: "2026-12-13",
      to: "2026-12-14",
      ...(after ? { after } : {}),
      limit: 2,
    });
    expect(second).toEqual({
      items: [expect.objectContaining({ id: "a000000000000001" })],
      nextCursor: null,
    });
    const verified = await listAppCharges({
      store,
      patientId,
      status: "verified",
      limit: 10,
    });
    expect(verified.items.map((c) => c.id)).toEqual(["a000000000000002"]);
    expect(decodeChargeCursor("basura")).toBeNull();
  });

  it("agenda del día en orden de hora; día inválido es null", async () => {
    const store = memoryPayments(
      [],
      [
        charge("a000000000000002", "2026-12-14T12:00:00-06:00"),
        charge("a000000000000001", "2026-12-14T09:00:00-06:00"),
        charge("a000000000000003", "2026-12-15T09:00:00-06:00"),
      ],
    );
    const items = await appAgenda({ store, patientId, day: "2026-12-14" });
    expect(items?.map((c) => c.id)).toEqual([
      "a000000000000001",
      "a000000000000002",
    ]);
    expect(await appAgenda({ store, patientId, day: "2026-02-30" })).toBeNull();
    expect(validDay("2026-12-14")).toBe(true);
    expect(validDay("14-12-2026")).toBe(false);
  });

  it("cancela solo borradores, como Cancelar, y publica charge.updated", async () => {
    const store = memoryPayments(
      [],
      [
        charge("a000000000000001", "2026-12-15T10:00:00-06:00"),
        charge("a000000000000002", "2026-12-15T10:00:00-06:00", {
          status: "pending",
        }),
        charge("a000000000000003", "2026-12-15T10:00:00-06:00", {
          operatorId: "op-2",
        }),
      ],
    );
    const events = memoryEventOutbox();
    const cancel = (id: string) =>
      cancelAppCharge({
        store,
        events,
        businessId: "biz-1",
        operatorId: "op-1",
        id,
        now: NOW,
      });
    const ok = await cancel("a000000000000001");
    expect(ok).toMatchObject({
      kind: "cancelled",
      charge: { status: "cancelled", attendance: "cancelled" },
    });
    expect(await cancel("a000000000000001")).toMatchObject({
      kind: "conflict",
      message: expect.stringContaining("ya estaba cancelado"),
    });
    expect(await cancel("a000000000000002")).toMatchObject({
      kind: "conflict",
    });
    expect(await cancel("a000000000000003")).toMatchObject({
      kind: "conflict",
      message: expect.stringContaining("Solo quien preparó"),
    });
    expect(await cancel("ffffffffffffffff")).toEqual({ kind: "not_found" });
    expect(events.events).toEqual([
      expect.objectContaining({
        type: "charge.updated",
        businessId: "biz-1",
        data: { chargeId: "a000000000000001", status: "cancelled" },
      }),
    ]);
  });
});
