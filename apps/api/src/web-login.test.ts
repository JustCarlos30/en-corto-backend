import type { AddressInfo } from "node:net";
import type { TemplateStore, WebLoginStore } from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { createApi } from "./index.js";
import { openOptionalWebLogin } from "./web-login.js";

describe("arranque sin permisos de Atlas para Entrar con Google", () => {
  it("si createIndex falla (Unauthorized), el login con Google queda apagado y la API arranca", async () => {
    const log = vi.fn();
    const unauthorized = Object.assign(
      new Error("not authorized on db to execute command { createIndexes }"),
      { code: 13, codeName: "Unauthorized" },
    );
    const store = await openOptionalWebLogin(
      () => Promise.reject(unauthorized),
      log,
    );
    expect(store).toBeUndefined();
    expect(log).toHaveBeenCalledWith("Web login unavailable; Google login off");
    // El mensaje es fijo: nunca el error del driver (puede traer detalles).
    expect(JSON.stringify(log.mock.calls)).not.toContain("createIndexes");

    // Sin webLogin, la API sigue arriba (salud y catálogo).
    const api = createApi({
      store: {
        insert: async () => {},
        get: async () => null,
        claim: async () => null,
        finish: async () => {},
      } satisfies TemplateStore,
      mode: "preview",
      token: "t",
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect(
        (await fetch(`${base}/login/start`, { method: "POST" })).status,
      ).toBe(404);
    } finally {
      await new Promise<void>((resolve) => api.close(() => resolve()));
    }
  });

  it("con permisos, devuelve el almacén tal cual", async () => {
    const store = {} as WebLoginStore;
    expect(await openOptionalWebLogin(async () => store, vi.fn())).toBe(store);
  });
});
