import { describe, expect, it, vi } from "vitest";
import {
  type Charge,
  dayTallyCounts,
  type EventOutbox,
  memoryEventOutbox,
  type PaymentStore,
  runPaymentMaintenance,
} from "./index.js";

// «¡Ya cayó!» nunca se descarta en silencio (DECISIONS.md, D7).

const now = new Date("2026-12-14T18:00:00Z");
const BIZ = "c00000000000000000001";

const verified = (id: string, over: Partial<Charge> = {}): Charge => ({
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
  draftExpiresAt: now.toISOString(),
  approvedAt: now.toISOString(),
  status: "verified",
  verifiedAt: now.toISOString(),
  attendance: "scheduled",
  transactionId: `tx-${id}`,
  notification: "queued",
  ...over,
});

/**
 * Fake con la máquina de estados del aviso, como el adaptador Mongo. El
 * segundo argumento queda de cuando el pendiente pedía sesión: ya no importa.
 */
function fakeStore(charges: Charge[], _session?: { open: boolean }) {
  const byId = new Map(charges.map((c) => [c.id, c]));
  const claim = (
    from: Charge["notification"],
    filter = (_: Charge) => true,
  ) => {
    const found = [...byId.values()].find(
      (c) => c.notification === from && c.status === "verified" && filter(c),
    );
    if (!found) return null;
    found.notification = "sending";
    return { ...found };
  };
  const store = {
    nextEvent: vi.fn(async () => null),
    expiring: vi.fn(async () => []),
    reminders: vi.fn(async () => []),
    get: vi.fn(async (id: string) => byId.get(id) ?? null),
    notification: vi.fn(async () => claim("queued")),
    pendingNotification: vi.fn(async () => claim("pending")),
    finishNotification: vi.fn(
      async (id: string, status: NonNullable<Charge["notification"]>) => {
        const c = byId.get(id);
        if (c?.notification === "sending") c.notification = status;
      },
    ),
    // D34: mismo conteo que el adaptador Mongo.
    dayTally: vi.fn(async (at: Date) => dayTallyCounts([...byId.values()], at)),
  };
  return { store: store as unknown as PaymentStore, byId, spies: store };
}

function deps(
  store: PaymentStore,
  extra: Partial<Parameters<typeof runPaymentMaintenance>[0]> = {},
) {
  return {
    store,
    gateway: { create: vi.fn(), get: vi.fn() },
    now: () => now,
    hasOperator: () => true,
    remind: vi.fn(async () => true),
    simulated: false,
    ...extra,
  };
}

describe("«¡Ya cayó!» sin perderse", () => {
  it("evento en el outbox (SSE y push) y queda entregado", async () => {
    const { store, byId } = fakeStore([verified("a1")], { open: true });
    const outbox = memoryEventOutbox();
    const d = deps(store, { events: { outbox, businessId: BIZ } });
    await runPaymentMaintenance(d);
    expect(outbox.events.map((e) => e.type)).toEqual([
      "charge.updated",
      "payment.verified",
    ]);
    expect(outbox.events[1]).toMatchObject({
      businessId: BIZ,
      operatorId: "op-1",
      data: { chargeId: "a1", amountMinor: 65_000, alias: "Ana" },
    });
    // Solo IDs y estados: nada de teléfonos.
    expect(JSON.stringify(outbox.events)).not.toContain("5512345678");
    expect(byId.get("a1")?.notification).toBe("accepted");
  });

  it("con plantilla: evento + plantilla aprobada", async () => {
    const { store, byId } = fakeStore([verified("a2")], { open: false });
    const outbox = memoryEventOutbox();
    const template = vi.fn(async () => "accepted" as const);
    const d = deps(store, { events: { outbox, businessId: BIZ }, template });
    await runPaymentMaintenance(d);
    expect(outbox.events.map((e) => e.type)).toContain("payment.verified");
    expect(template).toHaveBeenCalledWith(
      "op-1",
      expect.objectContaining({ id: "a2" }),
      { confirmed: 1, total: 1 },
    );
    expect(byId.get("a2")?.notification).toBe("accepted");
  });

  it("sin outbox y con la plantilla rechazada no hay canal: queda pendiente", async () => {
    const { store, byId } = fakeStore([verified("a4")], { open: false });
    const template = vi.fn(async () => "failed" as const);
    await runPaymentMaintenance(deps(store, { template }));
    expect(byId.get("a4")?.notification).toBe("pending");
  });

  it("si el outbox falla, vuelve a la cola y no avisa a medias", async () => {
    const { store, byId } = fakeStore([verified("a5")], { open: true });
    const broken: EventOutbox = {
      ...memoryEventOutbox(),
      publish: vi.fn(async () => {
        throw new Error("mongo");
      }),
    };
    const d = deps(store, { events: { outbox: broken, businessId: BIZ } });
    await runPaymentMaintenance(d);
    expect(byId.get("a5")?.notification).toBe("queued");
  });

  it("nunca avisa de un cobro que no está verificado", async () => {
    const { store, byId, spies } = fakeStore([], { open: true });
    const pending = verified("a6", { status: "pending" });
    byId.set(pending.id, pending);
    // Aunque el store lo entregara por error, el caso de uso lo descarta.
    spies.notification.mockImplementationOnce(async () => ({
      ...pending,
      notification: "sending",
    }));
    pending.notification = "sending";
    const outbox = memoryEventOutbox();
    const template = vi.fn(async () => "accepted" as const);
    const d = deps(store, { events: { outbox, businessId: BIZ }, template });
    await runPaymentMaintenance(d);
    expect(outbox.events).toHaveLength(0);
    expect(template).not.toHaveBeenCalled();
    expect(byId.get("a6")?.notification).toBe("unknown");
  });

  it("publica charge.updated cuando un cobro vence", async () => {
    const { notification: _, ...charge } = verified("a8", {
      status: "pending",
    });
    const { store, byId, spies } = fakeStore([charge], { open: true });
    Object.assign(spies, {
      expiring: vi.fn(async () => [charge]),
      expire: vi.fn(async () => {
        const c = byId.get("a8");
        if (c) c.status = "expired";
      }),
    });
    const outbox = memoryEventOutbox();
    const d = deps(store, {
      events: { outbox, businessId: BIZ },
      gateway: {
        create: vi.fn(),
        get: vi.fn(async () => ({
          id: "tx-a8",
          amountMinor: 65_000,
          status: "PENDING" as const,
          currency: "MXN",
          payableType: "API_CODI_PN",
          paymentMethod: "CODI",
        })),
      },
    });
    await runPaymentMaintenance(d);
    expect(outbox.events).toMatchObject([
      { type: "charge.updated", data: { chargeId: "a8", status: "expired" } },
    ]);
  });
});

describe("«¡Ya cayó!» sin texto libre por WhatsApp", () => {
  it("sin plantilla: push/SSE y queda entregado, nunca pendiente de un «Entrar»", async () => {
    const { store, byId } = fakeStore([verified("p1")], { open: false });
    const outbox = memoryEventOutbox();
    const d = deps(store, {
      events: { outbox, businessId: BIZ },
    });
    await runPaymentMaintenance(d);
    expect(outbox.events.map((e) => e.type)).toEqual([
      "charge.updated",
      "payment.verified",
    ]);
    expect(byId.get("p1")?.notification).toBe("accepted");
  });

  it("con plantilla: push/SSE y además la plantilla; aunque WhatsApp la rechace ya llegó por la app", async () => {
    const { store, byId } = fakeStore([verified("p2"), verified("p3")], {
      open: false,
    });
    const outbox = memoryEventOutbox();
    const template = vi
      .fn()
      .mockResolvedValueOnce("accepted")
      .mockResolvedValueOnce("failed");
    const d = deps(store, {
      events: { outbox, businessId: BIZ },
      template,
    });
    await runPaymentMaintenance(d);
    expect(template).toHaveBeenCalledTimes(2);
    expect(byId.get("p2")?.notification).toBe("accepted");
    expect(byId.get("p3")?.notification).toBe("accepted");
  });

  it("con una sesión vieja abierta tampoco manda texto libre", async () => {
    const { store, byId } = fakeStore(
      [verified("p4"), verified("p5", { notification: "pending" })],
      { open: true },
    );
    const outbox = memoryEventOutbox();
    const template = vi.fn(async () => "unknown" as const);
    const d = deps(store, {
      events: { outbox, businessId: BIZ },
      template,
    });
    await runPaymentMaintenance(d);
    expect(byId.get("p4")?.notification).toBe("unknown");
    expect(byId.get("p5")?.notification).toBe("accepted");
    expect(template).toHaveBeenCalledTimes(1);
    // El pendiente de antes del cambio no publica otro «¡Ya cayó!».
    expect(
      outbox.events.filter((e) => e.type === "payment.verified"),
    ).toHaveLength(1);
  });

  it("un pendiente se cierra sin sesión de WhatsApp ni Google y sin repetir el aviso", async () => {
    const { store, byId } = fakeStore([
      verified("p7", { notification: "pending" }),
    ]);
    const outbox = memoryEventOutbox();
    await runPaymentMaintenance(
      deps(store, { events: { outbox, businessId: BIZ } }),
    );
    expect(byId.get("p7")?.notification).toBe("accepted");
    expect(outbox.events).toHaveLength(0);
  });

  it("sin outbox ni plantilla no hay canal: queda pendiente, sin texto libre", async () => {
    const { store, byId } = fakeStore([verified("p6")], { open: true });
    const d = deps(store);
    await runPaymentMaintenance(d);
    await runPaymentMaintenance(d);
    expect(byId.get("p6")?.notification).toBe("pending");
  });
});

describe("D34 · «Van X de N» en la plantilla «¡Ya cayó!»", () => {
  // 12:00 en CDMX del 14 de diciembre.
  const others: Charge[] = [
    // Pagado antes, hoy a las 9:00.
    verified("p1", {
      notification: "accepted",
      appointmentAt: "2026-12-14T09:00:00-06:00",
    }),
    // Por pagar hoy a las 17:00 (invitación enviada).
    verified("p2", {
      status: "offered",
      notification: "accepted",
      appointmentAt: "2026-12-14T17:00:00-06:00",
    }),
    // Hoy a las 23:30 en CDMX (ya es 15 en UTC): cuenta como hoy.
    verified("p3", {
      status: "pending",
      notification: "accepted",
      appointmentAt: "2026-12-15T05:30:00.000Z",
    }),
    // Cancelado, vencido y borrador de hoy: no cuentan.
    verified("x1", {
      status: "cancelled",
      notification: "accepted",
      appointmentAt: "2026-12-14T10:00:00-06:00",
    }),
    verified("x2", {
      status: "expired",
      notification: "accepted",
      appointmentAt: "2026-12-14T11:00:00-06:00",
    }),
    verified("x3", {
      status: "draft",
      notification: "accepted",
      appointmentAt: "2026-12-14T12:00:00-06:00",
    }),
    // Mañana y ayer (en CDMX): no cuentan.
    verified("x4", {
      notification: "accepted",
      appointmentAt: "2026-12-15T09:00:00-06:00",
    }),
    verified("x5", {
      notification: "accepted",
      appointmentAt: "2026-12-13T23:00:00-06:00",
    }),
  ];

  it("cuenta los confirmados y el total del día en CDMX, con este pago incluido", async () => {
    const { store } = fakeStore([
      verified("a9", { appointmentAt: "2026-12-14T13:00:00-06:00" }),
      ...others,
    ]);
    const template = vi.fn(async () => "accepted" as const);
    await runPaymentMaintenance(
      deps(store, {
        events: { outbox: memoryEventOutbox(), businessId: BIZ },
        template,
      }),
    );
    expect(template).toHaveBeenCalledWith(
      "op-1",
      expect.objectContaining({ id: "a9" }),
      { confirmed: 2, total: 4 },
    );
  });

  it("si el conteo falla, no sale una plantilla con números inventados y el push sí", async () => {
    const { store, byId, spies } = fakeStore([verified("a10")]);
    spies.dayTally.mockRejectedValueOnce(new Error("mongo"));
    const outbox = memoryEventOutbox();
    const template = vi.fn(async () => "accepted" as const);
    await runPaymentMaintenance(
      deps(store, { events: { outbox, businessId: BIZ }, template }),
    );
    expect(template).not.toHaveBeenCalled();
    expect(outbox.events.map((e) => e.type)).toContain("payment.verified");
    expect(byId.get("a10")?.notification).toBe("accepted");
  });

  it("nunca manda menos de 1 confirmado ni más confirmados que el total", async () => {
    const { store, spies } = fakeStore([verified("a11")]);
    spies.dayTally.mockResolvedValueOnce({ confirmed: 0, total: 0 });
    const template = vi.fn(async () => "accepted" as const);
    await runPaymentMaintenance(
      deps(store, {
        events: { outbox: memoryEventOutbox(), businessId: BIZ },
        template,
      }),
    );
    expect(template).toHaveBeenCalledWith("op-1", expect.anything(), {
      confirmed: 1,
      total: 1,
    });
  });
});

describe("D42 · «¡Ya cayó!» queda escrito en el chat", () => {
  it("una vez por pago, con alias e importe, después del evento", async () => {
    const { store, byId } = fakeStore([verified("a1")]);
    const outbox = memoryEventOutbox();
    const chat = vi.fn(async () => undefined);
    const d = deps(store, { events: { outbox, businessId: BIZ }, chat });
    await runPaymentMaintenance(d);
    await runPaymentMaintenance(d);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a1" }),
      "¡Ya cayó! Ana pagó $650.00 y su cita quedó apartada.",
    );
    expect(byId.get("a1")?.notification).toBe("accepted");
  });

  it("si el chat falla, el aviso no se pierde ni se repite", async () => {
    const { store, byId } = fakeStore([verified("a1")]);
    const outbox = memoryEventOutbox();
    const chat = vi.fn(async () => {
      throw new Error("sin chat");
    });
    const d = deps(store, { events: { outbox, businessId: BIZ }, chat });
    await runPaymentMaintenance(d);
    await runPaymentMaintenance(d);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(byId.get("a1")?.notification).toBe("accepted");
  });

  it("sin outbox no hay app: no se escribe en el chat", async () => {
    const { store } = fakeStore([verified("a1")]);
    const chat = vi.fn(async () => undefined);
    await runPaymentMaintenance(deps(store, { chat }));
    expect(chat).not.toHaveBeenCalled();
  });
});
