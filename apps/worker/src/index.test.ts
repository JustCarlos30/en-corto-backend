import { setTimeout as sleep } from "node:timers/promises";
import type { TemplateStore } from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { runWorker } from "./index.js";

describe("worker loop", () => {
  it("corre las tareas de la API v1 (chat de la app, push, códigos, banco)", async () => {
    const controller = new AbortController();
    const store: TemplateStore = {
      insert: vi.fn(),
      get: vi.fn(),
      claim: vi.fn(),
      finish: vi.fn(),
    };
    const processAppChat = vi.fn(async () => true);
    const processPush = vi.fn(async () => {});
    const processBanks = vi.fn(async () => false);
    const processOtp = vi.fn(async () => {
      controller.abort();
      return true;
    });
    await runWorker({
      store,
      mode: "preview",
      sender: null,
      processAppChat,
      processPush,
      processBanks,
      processOtp,
      templatesEnabled: false,
      pollMs: 1,
      signal: controller.signal,
    });
    for (const task of [processAppChat, processPush, processBanks, processOtp])
      expect(task).toHaveBeenCalledTimes(1);
  });

  it("runs chat independently of login without claiming generic template jobs", async () => {
    const controller = new AbortController();
    const store: TemplateStore = {
      insert: vi.fn(),
      get: vi.fn(),
      claim: vi.fn(),
      finish: vi.fn(),
    };
    const processChat = vi.fn(async () => {
      controller.abort();
      return true;
    });
    await runWorker({
      store,
      mode: "preview",
      sender: null,
      processChat,
      templatesEnabled: false,
      pollMs: 1,
      signal: controller.signal,
    });
    expect(processChat).toHaveBeenCalledTimes(1);
    expect(store.claim).not.toHaveBeenCalled();
  });

  it("claims only its mode, waits between failures and cancels its wait promptly", async () => {
    const controller = new AbortController();
    const claim = vi
      .fn()
      .mockRejectedValue(new Error("private database error"));
    const onError = vi.fn();
    const store: TemplateStore = {
      insert: vi.fn(),
      get: vi.fn(),
      claim,
      finish: vi.fn(),
    };
    const running = runWorker({
      store,
      mode: "preview",
      sender: null,
      pollMs: 50,
      signal: controller.signal,
      onError,
    });
    try {
      await sleep(10);
      expect(claim).toHaveBeenCalledTimes(1);
      expect(claim).toHaveBeenCalledWith("preview", expect.any(String));
      expect(onError).toHaveBeenCalledWith();
      await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(2), {
        interval: 5,
        timeout: 200,
      });
    } finally {
      controller.abort();
      await running;
    }
  });

  it("does not process any job after shutdown has been requested", async () => {
    const controller = new AbortController();
    controller.abort();
    const claim = vi.fn();
    const store: TemplateStore = {
      insert: vi.fn(),
      get: vi.fn(),
      claim,
      finish: vi.fn(),
    };
    await runWorker({
      store,
      mode: "preview",
      sender: null,
      pollMs: 1,
      signal: controller.signal,
    });
    expect(claim).not.toHaveBeenCalled();
  });
});
