import { describe, expect, it } from "vitest";
import {
  appAgenda,
  type Charge,
  cancelAppCharge,
  decodeChargeCursor,
  listAppCharges,
  memoryChargeRequests,
  memoryEventOutbox,
  memoryPayments,
  runChargeRequests,
  toAppCharge,
  validDay,
} from "./index.js";

const NOW = new Date("2026-12-14T18:00:00.000Z");
/** `publicId` del directorio de pacientes (D9): el mismo de /v1/patients. */
const PUBLIC_ID = "0123456789abcdef01234567";
const patientIds = async (phones: readonly string[]) =>
  new Map(phones.filter((p) => p === "5512345678").map((p) => [p, PUBLIC_ID]));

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
      PUBLIC_ID,
    );
    const text = JSON.stringify(out);
    expect(text).not.toContain("5512345678");
    expect(text).not.toContain("5599999999");
    expect(text).not.toContain("tx");
    expect(out.patient).toEqual({
      id: PUBLIC_ID,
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
        PUBLIC_ID,
      ).verifiedAt,
    ).toBe("2026-12-14T18:00:00.000Z");
    // Sin paciente en el directorio: id null (nunca el teléfono).
    expect(
      toAppCharge(charge("x", "2026-12-15T10:00:00-06:00"), null).patient.id,
    ).toBeNull();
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
      patientIds,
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
      patientIds,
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
      patientIds,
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
    const items = await appAgenda({ store, patientIds, day: "2026-12-14" });
    expect(items?.map((c) => c.id)).toEqual([
      "a000000000000001",
      "a000000000000002",
    ]);
    expect(
      await appAgenda({ store, patientIds, day: "2026-02-30" }),
    ).toBeNull();
    expect(validDay("2026-12-14")).toBe(true);
    expect(validDay("14-12-2026")).toBe(false);
  });

  it("cancelar encola y el worker ejecuta (el api no escribe cobros)", async () => {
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
    const requests = memoryChargeRequests();
    // El api solo ve get (lectura) y la cola; cualquier escritura falla.
    const readOnly = {
      get: (id: string) => store.get(id),
    };
    // «Worker»: atiende la cola cada pocos ms mientras el api espera.
    const worker = setInterval(() => {
      void runChargeRequests({
        requests,
        store,
        events,
        businessId: "biz-1",
        now: () => NOW,
      });
    }, 5);
    const cancel = (id: string) =>
      cancelAppCharge({
        store: readOnly,
        requests,
        operatorId: "op-1",
        id,
        now: NOW,
        waitMs: 1000,
        pollMs: 5,
      });
    try {
      const ok = await cancel("a000000000000001");
      expect(ok).toMatchObject({
        kind: "cancelled",
        charge: { status: "cancelled", attendance: "cancelled" },
      });
      expect(await cancel("a000000000000001")).toMatchObject({
        kind: "conflict",
        message: expect.stringContaining("ya estaba cancelado"),
      });
      // Pendiente de pago también se cancela (D24).
      expect(await cancel("a000000000000002")).toMatchObject({
        kind: "cancelled",
        charge: { status: "cancelled" },
      });
      expect(await cancel("a000000000000003")).toMatchObject({
        kind: "conflict",
        message: expect.stringContaining("Solo quien preparó"),
      });
      expect(await cancel("ffffffffffffffff")).toEqual({ kind: "not_found" });
    } finally {
      clearInterval(worker);
    }
    // Solo los cancelables llegaron a la cola; los demás se rechazaron leyendo.
    expect(requests.requests).toHaveLength(2);
    expect(events.events).toEqual([
      expect.objectContaining({
        type: "charge.updated",
        businessId: "biz-1",
        data: { chargeId: "a000000000000001", status: "cancelled" },
      }),
      expect.objectContaining({
        type: "charge.updated",
        data: { chargeId: "a000000000000002", status: "cancelled" },
      }),
    ]);
  });

  it("sin worker, cancelar responde con el estado actual (202)", async () => {
    const store = memoryPayments(
      [],
      [charge("a000000000000001", "2026-12-15T10:00:00-06:00")],
    );
    const requests = memoryChargeRequests();
    const result = await cancelAppCharge({
      store,
      requests,
      operatorId: "op-1",
      id: "a000000000000001",
      now: NOW,
      waitMs: 20,
      pollMs: 5,
    });
    expect(result).toMatchObject({
      kind: "queued",
      charge: { status: "draft" },
    });
    // Pedir otra vez no duplica el pedido abierto.
    await cancelAppCharge({
      store,
      requests,
      operatorId: "op-1",
      id: "a000000000000001",
      now: NOW,
      waitMs: 0,
    });
    expect(requests.requests).toHaveLength(1);
    expect(store.charges[0]?.status).toBe("draft");
  });
});
