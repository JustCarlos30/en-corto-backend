import { describe, expect, it, vi } from "vitest";
import {
  type Charge,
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

/** Fake con la máquina de estados del aviso, como el adaptador Mongo. */
function fakeStore(charges: Charge[], session: { open: boolean }) {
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
    pendingNotification: vi.fn(async () =>
      session.open ? claim("pending") : null,
    ),
    canNotify: vi.fn(async () => session.open),
    finishNotification: vi.fn(
      async (id: string, status: NonNullable<Charge["notification"]>) => {
        const c = byId.get(id);
        if (c?.notification === "sending") c.notification = status;
      },
    ),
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
    notify: vi.fn(async () => {}),
    remind: vi.fn(async () => true),
    simulated: false,
    ...extra,
  };
}

describe("«¡Ya cayó!» sin perderse", () => {
  it("con sesión de WhatsApp: evento + texto libre", async () => {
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
    expect(d.notify).toHaveBeenCalledWith(
      "op-1",
      "a1",
      expect.stringContaining("¡Ya cayó!"),
    );
    expect(byId.get("a1")?.notification).toBe("accepted");
  });

  it("sin sesión y con plantilla: evento + plantilla aprobada", async () => {
    const { store, byId } = fakeStore([verified("a2")], { open: false });
    const outbox = memoryEventOutbox();
    const template = vi.fn(async () => "accepted" as const);
    const d = deps(store, { events: { outbox, businessId: BIZ }, template });
    await runPaymentMaintenance(d);
    expect(outbox.events.map((e) => e.type)).toContain("payment.verified");
    expect(template).toHaveBeenCalledWith(
      "op-1",
      expect.objectContaining({ id: "a2" }),
    );
    expect(d.notify).not.toHaveBeenCalled();
    expect(byId.get("a2")?.notification).toBe("accepted");
  });

  it("sin sesión ni plantilla: evento ahora y WhatsApp en su próximo «Entrar»", async () => {
    const session = { open: false };
    const { store, byId } = fakeStore([verified("a3")], session);
    const outbox = memoryEventOutbox();
    const d = deps(store, { events: { outbox, businessId: BIZ } });
    await runPaymentMaintenance(d);
    expect(outbox.events.map((e) => e.type)).toContain("payment.verified");
    expect(d.notify).not.toHaveBeenCalled();
    expect(byId.get("a3")?.notification).toBe("pending");
    // Sigue pendiente mientras no entre.
    await runPaymentMaintenance(d);
    expect(byId.get("a3")?.notification).toBe("pending");
    // Entra por WhatsApp: le llega y el evento no se repite.
    session.open = true;
    await runPaymentMaintenance(d);
    expect(d.notify).toHaveBeenCalledTimes(1);
    expect(byId.get("a3")?.notification).toBe("accepted");
    expect(
      outbox.events.filter((e) => e.type === "payment.verified"),
    ).toHaveLength(1);
  });

  it("plantilla rechazada: queda pendiente del «Entrar»", async () => {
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
    expect(d.notify).not.toHaveBeenCalled();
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
    expect(d.notify).not.toHaveBeenCalled();
    expect(template).not.toHaveBeenCalled();
    expect(byId.get("a6")?.notification).toBe("unknown");
  });

  it("sin outbox (api v1 apagada) WhatsApp sigue como antes", async () => {
    const { store, byId } = fakeStore([verified("a7")], { open: true });
    const d = deps(store);
    await runPaymentMaintenance(d);
    expect(d.notify).toHaveBeenCalledTimes(1);
    expect(byId.get("a7")?.notification).toBe("accepted");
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

describe("«¡Ya cayó!» con OPERATOR_WHATSAPP=pointer", () => {
  it("sin plantilla: push/SSE y queda entregado, nunca pendiente de un «Entrar»", async () => {
    const { store, byId } = fakeStore([verified("p1")], { open: false });
    const outbox = memoryEventOutbox();
    const d = deps(store, {
      events: { outbox, businessId: BIZ },
      pointer: true,
    });
    await runPaymentMaintenance(d);
    expect(outbox.events.map((e) => e.type)).toEqual([
      "charge.updated",
      "payment.verified",
    ]);
    expect(d.notify).not.toHaveBeenCalled();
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
      pointer: true,
    });
    await runPaymentMaintenance(d);
    expect(template).toHaveBeenCalledTimes(2);
    expect(d.notify).not.toHaveBeenCalled();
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
      pointer: true,
    });
    await runPaymentMaintenance(d);
    expect(d.notify).not.toHaveBeenCalled();
    expect(byId.get("p4")?.notification).toBe("unknown");
    expect(byId.get("p5")?.notification).toBe("accepted");
    expect(template).toHaveBeenCalledTimes(1);
    // El pendiente de antes del cambio no publica otro «¡Ya cayó!».
    expect(
      outbox.events.filter((e) => e.type === "payment.verified"),
    ).toHaveLength(1);
  });

  it("sin outbox ni plantilla no hay canal: queda pendiente, sin texto libre", async () => {
    const { store, byId } = fakeStore([verified("p6")], { open: true });
    const d = deps(store, { pointer: true });
    await runPaymentMaintenance(d);
    await runPaymentMaintenance(d);
    expect(d.notify).not.toHaveBeenCalled();
    expect(byId.get("p6")?.notification).toBe("pending");
  });
});
