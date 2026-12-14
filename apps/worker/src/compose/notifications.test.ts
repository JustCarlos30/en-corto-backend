import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type DeviceStore,
  memoryEventOutbox,
  type PushSender,
} from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import {
  createPreviewPushSender,
  createPushStep,
  createYaCayoTemplate,
  paymentNoticePorts,
} from "./notifications.js";

const t0 = new Date("2026-12-14T18:00:00Z");

describe("composición de push y «¡Ya cayó!» del worker", () => {
  it("sin plantilla, en preview o sin llave: no hay plantilla (queda pendiente)", () => {
    const base = {
      phoneNumberId: "123",
      phoneOf: async () => "5215511112222",
    };
    expect(
      createYaCayoTemplate({
        ...base,
        config: { pollMs: 2000 },
        mode: "live",
        apiKey: "k",
      }),
    ).toBeUndefined();
    const config = {
      pollMs: 2000,
      yaCayoTemplate: { name: "ya_cayo", language: "es_MX" },
    };
    expect(
      createYaCayoTemplate({ ...base, config, mode: "preview", apiKey: "k" }),
    ).toBeUndefined();
    expect(
      createYaCayoTemplate({ ...base, config, mode: "live" }),
    ).toBeUndefined();
    expect(
      createYaCayoTemplate({ ...base, config, mode: "live", apiKey: "k" }),
    ).toBeTypeOf("function");
  });

  it("puertos del consultorio solo con outbox", () => {
    const outbox = memoryEventOutbox();
    expect(paymentNoticePorts({ businessId: "b1" })).toEqual({});
    expect(paymentNoticePorts({ outbox, businessId: "b1" })).toEqual({
      events: { outbox, businessId: "b1" },
    });
  });

  it("el paso de push respeta APP_PUSH_POLL_MS", async () => {
    let now = t0;
    const outbox = memoryEventOutbox();
    const claim = vi.spyOn(outbox, "claimForPush");
    const devices: DeviceStore = {
      register: vi.fn(),
      remove: vi.fn(),
      removeForSession: vi.fn(),
      forEvent: vi.fn(async () => []),
      invalidate: vi.fn(),
      preferences: vi.fn(async () => DEFAULT_NOTIFICATION_PREFERENCES),
      savePreferences: vi.fn(),
    };
    const sender: PushSender = { send: vi.fn(async () => []) };
    const step = createPushStep({
      config: { pollMs: 2000 },
      mode: "live",
      outbox,
      devices: () => devices,
      sender,
      now: () => now,
    });
    await step();
    await step();
    expect(claim).toHaveBeenCalledTimes(1);
    now = new Date(t0.getTime() + 2000);
    await step();
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it("en preview el push no sale a Expo: ticket local y log sin token", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const lines: string[] = [];
    const outbox = memoryEventOutbox();
    await outbox.publish(
      {
        businessId: "b1",
        operatorId: "op1",
        type: "plan.created",
        data: { planId: "p1", steps: 1, expiresAt: t0.toISOString() },
      },
      t0,
    );
    const token = "ExponentPushToken[preview-device-1]";
    const devices: DeviceStore = {
      register: vi.fn(),
      remove: vi.fn(),
      removeForSession: vi.fn(),
      forEvent: vi.fn(async () => [
        {
          id: "d1",
          operatorId: "op1",
          businessId: "b1",
          platform: "ios" as const,
          expoToken: token,
          createdAt: t0.toISOString(),
        },
      ]),
      invalidate: vi.fn(),
      preferences: vi.fn(async () => DEFAULT_NOTIFICATION_PREFERENCES),
      savePreferences: vi.fn(),
    };
    const step = createPushStep({
      config: { pollMs: 2000 },
      mode: "preview",
      outbox,
      devices: () => devices,
      now: () => t0,
      log: (line) => lines.push(line),
    });
    await step();
    expect(fetch).not.toHaveBeenCalled();
    expect(devices.invalidate).not.toHaveBeenCalled();
    expect(lines).toEqual([
      "Push (preview): plan.created a 1 dispositivo(s), sin enviar a Expo.",
    ]);
    expect(lines.join("\n")).not.toContain(token);
    fetch.mockRestore();
  });

  it("el emisor de preview acepta cada mensaje sin recibos", async () => {
    const sender = createPreviewPushSender(() => {});
    expect(sender.receipts).toBeUndefined();
    const tickets = await sender.send([
      { to: "a", title: "t", body: "b" },
      { to: "b", title: "t", body: "b" },
    ]);
    expect(tickets.map((t) => [t.to, t.status])).toEqual([
      ["a", "ok"],
      ["b", "ok"],
    ]);
  });
});
