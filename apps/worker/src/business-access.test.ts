import { constants } from "node:fs";
import {
  createKapsoTemplateSender,
  operatorDirectory,
} from "@encorto/adapter-kapso";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOperatorReply,
  openOptionalWebLogin,
} from "./business-access.js";

const fs = vi.hoisted(() => ({
  mkdir: vi.fn(),
  lstat: vi.fn(),
  chmod: vi.fn(),
  open: vi.fn(),
  file: {
    stat: vi.fn(),
    chmod: vi.fn(),
    truncate: vi.fn(),
    writeFile: vi.fn(),
    close: vi.fn(),
  },
}));
vi.mock("node:fs/promises", () => fs);
const config = {
  businessId: "synthetic-business",
  phoneNumberId: "100000000",
  phones: ["15555550100"],
  origin: "https://example.test",
  mode: "preview" as "preview" | "live",
  apiKey: "synthetic-api-key",
};
const operatorId =
  [
    ...operatorDirectory(
      config.businessId,
      config.phoneNumberId,
      config.phones,
    ).keys(),
  ][0] ?? "";
let transport: ReturnType<typeof vi.fn>;
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.resetAllMocks();
  fs.mkdir.mockResolvedValue(undefined);
  fs.lstat.mockResolvedValue({
    isDirectory: () => true,
    uid: process.getuid?.(),
  });
  fs.open.mockResolvedValue(fs.file);
  fs.file.stat.mockResolvedValue({
    isFile: () => true,
    nlink: 1,
    uid: process.getuid?.(),
  });
  transport = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", transport);
});

describe("operator replies", () => {
  it("keeps operator text and patient templates on their separate configured destinations", async () => {
    const patient = "15555550200";
    const sender = createKapsoTemplateSender({
      apiKey: config.apiKey,
      phoneNumberId: config.phoneNumberId,
      recipient: patient,
      language: "es",
      names: {
        recordatorio: "synthetic_reminder",
        confirmacion: "synthetic_confirmation",
      },
    });
    transport.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ messages: [{ id: "synthetic-provider-id" }] }),
      ),
    );
    expect(await sender.send("recordatorio")).toEqual({
      status: "accepted",
      providerMessageId: "synthetic-provider-id",
    });
    await createOperatorReply({ ...config, mode: "live" })(
      operatorId,
      "command-key",
      "Plantilla enviada",
    );
    const bodies = transport.mock.calls.map((call) => JSON.parse(call[1].body));
    expect(bodies.map(({ to, type }) => ({ to, type }))).toEqual([
      { to: patient, type: "template" },
      { to: config.phones[0], type: "text" },
    ]);
    expect(bodies[1]).not.toHaveProperty("template");
  });

  it("replaces the last reply with command id and text in the private mailbox", async () => {
    const reply = createOperatorReply(config);
    await reply(operatorId, "message-key-one", "Primera");
    await reply(operatorId, "message-key-two", "Última");
    expect(fs.open).toHaveBeenLastCalledWith(
      `/tmp/yacayo-business-preview/${operatorId}.reply`,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    expect(fs.file.truncate).toHaveBeenCalledTimes(2);
    expect(fs.file.writeFile).toHaveBeenLastCalledWith(
      JSON.stringify({ id: "message-key-two", text: "Última" }),
      "utf8",
    );
    expect(fs.file.chmod).toHaveBeenCalledWith(0o600);
    expect(transport).not.toHaveBeenCalled();
  });

  it("resolves text only to its business operator and never retries transport failures", async () => {
    const reply = createOperatorReply({ ...config, mode: "live" });
    await reply(operatorId, "message-key", "Ayuda");
    expect(JSON.parse(transport.mock.calls[0]?.[1].body)).toMatchObject({
      to: config.phones[0],
      type: "text",
      text: { body: "Ayuda" },
    });
    const foreignId =
      [
        ...operatorDirectory(
          "foreign-business",
          config.phoneNumberId,
          config.phones,
        ).keys(),
      ][0] ?? "";
    await expect(reply(foreignId, "message-key", "Ayuda")).rejects.toThrow(
      "Business reply delivery failed",
    );
    expect(transport).toHaveBeenCalledTimes(1);
    transport.mockRejectedValueOnce(new Error("private provider detail"));
    await expect(reply(operatorId, "message-key-two", "Uso")).rejects.toThrow(
      /^Business reply delivery failed$/,
    );
    expect(transport).toHaveBeenCalledTimes(2);
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("reuses an existing private directory and replaces the previous preview", async () => {
    const reply = createOperatorReply(config);
    await reply(operatorId, "one", "Primera");
    fs.mkdir.mockRejectedValueOnce({ code: "EEXIST" });
    await reply(operatorId, "two", "Segunda");
    expect(fs.file.truncate).toHaveBeenCalledTimes(2);
    expect(fs.mkdir).toHaveBeenCalledWith("/tmp/yacayo-business-preview", {
      mode: 0o700,
    });
    expect(fs.chmod).toHaveBeenCalledWith(
      "/tmp/yacayo-business-preview",
      0o700,
    );
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects symlink directories and multiply-linked files before writing", async () => {
    const reply = createOperatorReply(config);
    fs.lstat.mockResolvedValueOnce({
      isDirectory: () => false,
      uid: process.getuid?.(),
    });
    await expect(reply(operatorId, "one", "Hola")).rejects.toThrow(
      "Business reply delivery failed",
    );
    expect(fs.open).not.toHaveBeenCalled();
    fs.file.stat.mockResolvedValueOnce({
      isFile: () => true,
      nlink: 2,
      uid: process.getuid?.(),
    });
    await expect(reply(operatorId, "two", "Hola")).rejects.toThrow(
      "Business reply delivery failed",
    );
    expect(fs.file.truncate).not.toHaveBeenCalled();
    expect(fs.file.close).toHaveBeenCalledTimes(1);
  });
});

describe("arranque del worker sin permisos de Atlas para Entrar con Google", () => {
  it("si createIndex falla, apaga solo el login con Google y no detiene el worker", async () => {
    const log = vi.fn();
    const unauthorized = Object.assign(new Error("not authorized"), {
      code: 13,
      codeName: "Unauthorized",
    });
    await expect(
      openOptionalWebLogin(() => Promise.reject(unauthorized), log),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("Web login unavailable; Google login off");
  });
});
