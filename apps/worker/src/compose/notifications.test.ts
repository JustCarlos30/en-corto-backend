import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type DeviceStore,
  memoryEventOutbox,
  type PushSender,
} from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import {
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
});
