import {
  type Charge,
  DEFAULT_NOTIFICATION_PREFERENCES,
  type DeviceStore,
  memoryEventOutbox,
  type PushSender,
} from "@encorto/application";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPreviewPushSender,
  createPushStep,
  createYaCayoTemplate,
  paymentNoticePorts,
  templateAmount,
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

describe("D34 · «¡Ya cayó!» con `pago_confirmado` (4 variables)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("importe sin centavos de más y el conteo del día como {{3}} y {{4}}", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const template = createYaCayoTemplate({
      config: {
        pollMs: 2000,
        yaCayoTemplate: { name: "pago_confirmado", language: "es_MX" },
      },
      mode: "live",
      apiKey: "k",
      phoneNumberId: "123",
      phoneOf: async () => "5215511112222",
    });
    if (!template) throw new Error();
    const charge = {
      id: "c1",
      operatorId: "op-1",
      patient: { alias: "Ana", phone: "5512345678" },
      amountMinor: 55_000,
    } as Charge;
    expect(await template("op-1", charge, { confirmed: 3, total: 5 })).toBe(
      "accepted",
    );
    const body = JSON.parse(
      String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    );
    expect(body.template.name).toBe("pago_confirmado");
    expect(body.template.components[0].parameters).toEqual([
      { type: "text", text: "Ana" },
      { type: "text", text: "$550" },
      { type: "text", text: "3" },
      { type: "text", text: "5" },
    ]);
    // Nunca el teléfono del paciente.
    expect(JSON.stringify(body)).not.toContain("5512345678");
  });

  it("formato del importe", () => {
    expect(templateAmount(55_000)).toBe("$550");
    expect(templateAmount(120_000)).toBe("$1,200");
    expect(templateAmount(55_050)).toBe("$550.50");
    expect(templateAmount(1)).toBe("$0.01");
  });
});
