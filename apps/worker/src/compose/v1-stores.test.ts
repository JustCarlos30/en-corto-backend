import { describe, expect, it, vi } from "vitest";
import { type V1StoreOpeners, v1StoresReady } from "./v1-stores.js";

const ok = () => vi.fn(async () => ({}));
const denied = (collection: string) =>
  vi.fn(async () => {
    throw Object.assign(
      new Error(
        `not authorized on yacayo to execute command { createIndexes: "${collection}" }`,
      ),
      { name: "MongoServerError", code: 13, codeName: "Unauthorized" },
    );
  });
const openers = (over: Partial<V1StoreOpeners> = {}): V1StoreOpeners => ({
  openEventOutbox: ok(),
  openChargeRequests: ok(),
  openAppChat: ok(),
  openAppSessionStore: ok(),
  openDeviceStore: ok(),
  openOtpStore: ok(),
  ...over,
});

describe("colecciones de API v1 en el worker", () => {
  it("con todo abierto enciende las tareas v1 sin escribir en el log", async () => {
    const log = vi.fn();
    expect(await v1StoresReady(openers(), log)).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it("sin permisos no lanza: apaga v1 con una línea que nombra la colección", async () => {
    const log = vi.fn();
    const mongo = openers({ openAppChat: denied("chat_messages") });
    expect(await v1StoresReady(mongo, log)).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain("el chat de la app");
    expect(line).toContain("Unauthorized (13), colección chat_messages");
    expect(line).toContain("los cobros y la conciliación de pey siguen");
    // No sigue abriendo después de la primera falla.
    expect(mongo.openAppSessionStore).not.toHaveBeenCalled();
  });
});
