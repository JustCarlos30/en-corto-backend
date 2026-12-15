import { describe, expect, it, vi } from "vitest";
import {
  createPushDelivery,
  DEFAULT_NOTIFICATION_PREFERENCES,
  type Device,
  type DeviceStore,
  memoryEventOutbox,
  type NotificationPreferences,
  PATIENT_ALERT_KINDS,
  PATIENT_ALERT_PUSH,
  type PushSender,
  pushContent,
  RECEIPT_DELAY_MS,
} from "./index.js";

const t0 = new Date("2026-12-14T18:00:00Z");
const token = (n: number) => `ExponentPushToken[device-token-${n}]`;

/** DeviceStore mínimo para estas pruebas (el adaptador real es de otro módulo). */
function devices(
  rows: Device[],
  prefs: Record<string, Partial<NotificationPreferences>> = {},
) {
  const invalid: string[] = [];
  const store: DeviceStore = {
    async register() {
      throw new Error("no usado");
    },
    async remove() {
      return "none";
    },
    async removeForSession() {},
    async forEvent(businessId, operatorId) {
      return rows.filter(
        (d) =>
          d.businessId === businessId &&
          !invalid.includes(d.expoToken) &&
          (!operatorId || d.operatorId === operatorId),
      );
    },
    async invalidate(expoToken) {
      invalid.push(expoToken);
    },
    async preferences(operatorId) {
      return { ...DEFAULT_NOTIFICATION_PREFERENCES, ...prefs[operatorId] };
    },
    async savePreferences() {
      return DEFAULT_NOTIFICATION_PREFERENCES;
    },
  };
  return { store, invalid };
}

const device = (n: number, operatorId: string, businessId = "b1"): Device => ({
  id: `d${n}`,
  operatorId,
  businessId,
  platform: "ios",
  expoToken: token(n),
  createdAt: t0.toISOString(),
});

const verifiedEvent = {
  businessId: "b1",
  operatorId: "op-1",
  type: "payment.verified" as const,
  data: {
    chargeId: "abcdef0123456789",
    amountMinor: 65_000,
    alias: "Ana",
    verifiedAt: t0.toISOString(),
  },
};

describe("push con Expo (D5)", () => {
  it("«¡Ya cayó!» con alias e importe, solo a la operadora y una vez", async () => {
    const outbox = memoryEventOutbox();
    const { store } = devices([
      device(1, "op-1"),
      device(2, "op-2"),
      device(3, "op-1", "b2"),
    ]);
    const sender: PushSender = {
      send: vi.fn<PushSender["send"]>(async (messages) =>
        messages.map((m, i) => ({
          to: m.to,
          status: "ok" as const,
          ticketId: `t${i}`,
        })),
      ),
    };
    const push = createPushDelivery({
      outbox,
      devices: () => store,
      sender,
      now: () => t0,
    });
    await outbox.publish(verifiedEvent, t0);
    expect(await push.run()).toBe(1);
    const [messages] = vi.mocked(sender.send).mock.calls[0] ?? [];
    expect(messages).toEqual([
      {
        to: token(1),
        title: "¡Ya cayó!",
        body: "Ana pagó $650.00",
        // Contrato `PushData`: solo tipo e id.
        data: { type: "payment.verified", chargeId: "abcdef0123456789" },
      },
    ]);
    // Reclamado: no se vuelve a mandar.
    expect(await push.run()).toBe(0);
  });

  it("respeta las preferencias de cada operadora", async () => {
    const outbox = memoryEventOutbox();
    const { store } = devices([device(1, "op-1"), device(2, "op-2")], {
      "op-1": { planCreated: false },
    });
    const sender: PushSender = { send: vi.fn(async () => []) };
    const push = createPushDelivery({
      outbox,
      devices: () => store,
      sender,
      now: () => t0,
    });
    await outbox.publish(
      {
        businessId: "b1",
        type: "plan.created",
        data: { planId: "p1", steps: 2, expiresAt: t0.toISOString() },
      },
      t0,
    );
    // charge.updated no avisa por push (solo SSE).
    await outbox.publish(
      {
        businessId: "b1",
        operatorId: "op-2",
        type: "charge.updated",
        data: { chargeId: "c", status: "expired" },
      },
      t0,
    );
    expect(await push.run()).toBe(1);
    const [messages] = vi.mocked(sender.send).mock.calls[0] ?? [];
    expect(messages?.map((m) => m.to)).toEqual([token(2)]);
  });

  it("DeviceNotRegistered en ticket o recibo borra el token", async () => {
    let now = t0;
    const outbox = memoryEventOutbox();
    const { store, invalid } = devices([device(1, "op-1"), device(2, "op-1")]);
    const sender: PushSender = {
      send: vi.fn<PushSender["send"]>(async (messages) =>
        messages.map((m) =>
          m.to === token(1)
            ? { to: m.to, status: "invalid_token" as const }
            : { to: m.to, status: "ok" as const, ticketId: "tk-2" },
        ),
      ),
      receipts: vi.fn<NonNullable<PushSender["receipts"]>>(async (ids) =>
        ids.map((ticketId) => ({
          ticketId,
          status: "invalid_token" as const,
        })),
      ),
    };
    const push = createPushDelivery({
      outbox,
      devices: () => store,
      sender,
      now: () => now,
    });
    await outbox.publish(verifiedEvent, t0);
    await push.run();
    expect(invalid).toEqual([token(1)]);
    expect(sender.receipts).not.toHaveBeenCalled();
    expect(push.pendingReceipts()).toBe(1);
    now = new Date(t0.getTime() + RECEIPT_DELAY_MS);
    await push.run();
    expect(sender.receipts).toHaveBeenCalledWith(["tk-2"]);
    expect(invalid).toEqual([token(1), token(2)]);
    expect(push.pendingReceipts()).toBe(0);
  });

  it("lotes de 100 y una falla de Expo no tumba el paso", async () => {
    const outbox = memoryEventOutbox();
    const many = Array.from({ length: 150 }, (_, i) => device(i, "op-1"));
    const { store } = devices(many);
    const sender: PushSender = {
      send: vi
        .fn()
        .mockRejectedValueOnce(new Error("expo"))
        .mockResolvedValue([]),
    };
    const onError = vi.fn();
    const push = createPushDelivery({
      outbox,
      devices: () => store,
      sender,
      now: () => t0,
      onError,
    });
    await outbox.publish(verifiedEvent, t0);
    expect(await push.run()).toBe(150);
    expect(vi.mocked(sender.send).mock.calls.map(([m]) => m.length)).toEqual([
      100, 50,
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("no avisa lo que escribió la propia operadora ni lleva teléfonos", () => {
    expect(
      pushContent({
        id: "1",
        businessId: "b1",
        type: "chat.message",
        at: t0.toISOString(),
        data: { messageId: "m", role: "operadora" },
      }),
    ).toBeNull();
    expect(
      pushContent({
        id: "2",
        businessId: "b1",
        type: "charge.updated",
        at: t0.toISOString(),
        data: { chargeId: "c", status: "verified" },
      }),
    ).toBeNull();
  });

  it("data del push según el contrato y textos sin datos de más", () => {
    const at = t0.toISOString();
    expect(
      pushContent({
        id: "3",
        businessId: "b1",
        type: "plan.created",
        at,
        data: { planId: "p1", steps: 2, expiresAt: at },
      }),
    ).toEqual({
      pref: "planCreated",
      title: "En Corto",
      body: "Tienes un plan por aprobar",
      data: { type: "plan.created", planId: "p1" },
    });
    expect(
      pushContent({
        id: "4",
        businessId: "b1",
        type: "chat.message",
        at,
        data: { messageId: "m1", role: "asistente" },
      })?.data,
    ).toEqual({ type: "chat.message", messageId: "m1" });
    expect(
      pushContent({
        id: "5",
        businessId: "b1",
        type: "plan.updated",
        at,
        data: { planId: "p1", status: "done" },
      }),
    ).toBeNull();
  });

  it("patient.alert: un push por tipo con su preferencia, sin datos del paciente", () => {
    const at = t0.toISOString();
    for (const kind of PATIENT_ALERT_KINDS) {
      const content = pushContent({
        id: "6",
        businessId: "b1",
        operatorId: "op-1",
        type: "patient.alert",
        at,
        data: { chargeId: "c1", kind },
      });
      expect(content).toEqual({
        pref: "patientAlert",
        title: PATIENT_ALERT_PUSH[kind].title,
        body: PATIENT_ALERT_PUSH[kind].body,
        data: { type: "patient.alert", chargeId: "c1", kind },
      });
      expect(content?.body).not.toMatch(/\d{4}/);
    }
    // Con plan, ya avisa plan.created: no se duplica el push.
    expect(
      pushContent({
        id: "7",
        businessId: "b1",
        type: "patient.alert",
        at,
        data: { chargeId: "c1", kind: "move_requested", planId: "p1" },
      }),
    ).toBeNull();
  });

  it("patient.alert respeta la preferencia patientAlert", async () => {
    const outbox = memoryEventOutbox();
    const rows: Device[] = [device(1, "op-1")];
    const sender: PushSender = {
      send: vi.fn(async (messages: Parameters<PushSender["send"]>[0]) =>
        messages.map((m, i) => ({
          to: m.to,
          status: "ok" as const,
          ticketId: `t${i}`,
        })),
      ),
    };
    const on = createPushDelivery({
      outbox,
      devices: () => devices(rows).store,
      sender,
      now: () => t0,
    });
    await outbox.publish(
      {
        businessId: "b1",
        operatorId: "op-1",
        type: "patient.alert",
        data: { chargeId: "c1", kind: "patient_message" },
      },
      t0,
    );
    expect(await on.run()).toBe(1);
    const off = createPushDelivery({
      outbox,
      devices: () => devices(rows, { "op-1": { patientAlert: false } }).store,
      sender,
      now: () => t0,
    });
    await outbox.publish(
      {
        businessId: "b1",
        operatorId: "op-1",
        type: "patient.alert",
        data: { chargeId: "c1", kind: "patient_message" },
      },
      t0,
    );
    expect(await off.run()).toBe(0);
  });
});
