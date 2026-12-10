import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  createKapsoTemplateSender,
  operatorDirectory,
} from "@yacayo/adapter-kapso";
import { type BusinessAuthStore, LOGIN_LINK_MS } from "@yacayo/application";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOperatorReply,
  processNextBusinessLogin,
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
function makeStore() {
  const store = {
    reserveExchange: vi.fn(async () => 0),
    queueLogin: vi.fn(),
    claimLogin: vi
      .fn()
      .mockResolvedValueOnce({ requestId: "synthetic-request", operatorId })
      .mockResolvedValue(null),
    issueLink: vi.fn().mockResolvedValue(true),
    exchangeLink: vi.fn(),
    openSignupSession: vi.fn(async () => true),
    session: vi.fn(),
    revoke: vi.fn(),
  } satisfies BusinessAuthStore;
  return store;
}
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

describe("business login worker", () => {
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
    await processNextBusinessLogin(makeStore(), config);
    fs.mkdir.mockRejectedValueOnce({ code: "EEXIST" });
    await processNextBusinessLogin(makeStore(), config);
    expect(fs.file.truncate).toHaveBeenCalledTimes(2);
    const first = fs.file.writeFile.mock.calls[0]?.[0];
    const second = fs.file.writeFile.mock.calls[1]?.[0];
    expect(first).not.toBe(second);
    expect(transport).not.toHaveBeenCalled();
  });

  it("issues a random token once, stores only its digest, and writes preview privately without networking", async () => {
    const store = makeStore();
    expect(await processNextBusinessLogin(store, config)).toBe(true);
    const url = fs.file.writeFile.mock.calls[0]?.[0] as string;
    const token = url.split("#")[1] ?? "";
    expect(url).toBe(`${config.origin}/acceso#${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [requestId, hash, issuedAt, expiresAt] =
      store.issueLink.mock.calls[0] ?? [];
    expect(requestId).toBe("synthetic-request");
    expect(hash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(expiresAt.getTime() - issuedAt.getTime()).toBe(LOGIN_LINK_MS);
    expect(JSON.stringify(store.issueLink.mock.calls)).not.toContain(token);
    expect(fs.mkdir).toHaveBeenCalledWith("/tmp/yacayo-business-preview", {
      mode: 0o700,
    });
    expect(fs.chmod).toHaveBeenCalledWith(
      "/tmp/yacayo-business-preview",
      0o700,
    );
    expect(fs.open).toHaveBeenCalledWith(
      `/tmp/yacayo-business-preview/${operatorId}.link`,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    expect(fs.file.chmod).toHaveBeenCalledWith(0o600);
    expect(transport).not.toHaveBeenCalled();
    expect(await processNextBusinessLogin(store, config)).toBe(false);
    expect(store.issueLink).toHaveBeenCalledTimes(1);
    expect(fs.file.writeFile).toHaveBeenCalledTimes(1);
  });

  it("ignores operators revoked from configuration and atomic issuance losers", async () => {
    const revoked = makeStore();
    expect(
      await processNextBusinessLogin(revoked, { ...config, phones: [] }),
    ).toBe(true);
    expect(revoked.issueLink).not.toHaveBeenCalled();
    const lost = makeStore();
    lost.issueLink.mockResolvedValue(false);
    expect(await processNextBusinessLogin(lost, config)).toBe(true);
    expect(fs.open).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it("limits overlapping polls and sends live only to the configured operator", async () => {
    const store = makeStore();
    let release = () => {};
    transport.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(new Response(null, { status: 200 }));
        }),
    );
    const first = processNextBusinessLogin(store, { ...config, mode: "live" });
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(await processNextBusinessLogin(store, config)).toBe(false);
    expect(store.claimLogin).toHaveBeenCalledTimes(1);
    const otherStore = makeStore();
    expect(await processNextBusinessLogin(otherStore, config)).toBe(true);
    expect(otherStore.issueLink).not.toHaveBeenCalled();
    const body = JSON.parse(transport.mock.calls[0]?.[1].body);
    expect(body.to).toBe(config.phones[0]);
    expect(body.text.body).toContain(`${config.origin}/acceso#`);
    release();
    expect(await first).toBe(true);
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("never retries uncertain live sends and reports only a generic error", async () => {
    const store = makeStore();
    transport.mockRejectedValue(new Error("synthetic-secret"));
    await expect(
      processNextBusinessLogin(store, { ...config, mode: "live" }),
    ).rejects.toThrow(/^Business login processing failed$/);
    expect(
      await processNextBusinessLogin(store, { ...config, mode: "live" }),
    ).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(store.issueLink).toHaveBeenCalledTimes(1);
  });

  it("rejects symlink directories and multiply-linked files before writing", async () => {
    fs.lstat.mockResolvedValueOnce({
      isDirectory: () => false,
      uid: process.getuid?.(),
    });
    await expect(processNextBusinessLogin(makeStore(), config)).rejects.toThrow(
      "Business login processing failed",
    );
    expect(fs.open).not.toHaveBeenCalled();
    fs.file.stat.mockResolvedValueOnce({
      isFile: () => true,
      nlink: 2,
      uid: process.getuid?.(),
    });
    await expect(processNextBusinessLogin(makeStore(), config)).rejects.toThrow(
      "Business login processing failed",
    );
    expect(fs.file.truncate).not.toHaveBeenCalled();
    expect(fs.file.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    "https://example.test/chosen",
    "https://user:secret@example.test",
    "https://example.test#chosen",
  ])("rejects non-origin configuration %s before claiming", async (origin) => {
    const store = makeStore();
    await expect(
      processNextBusinessLogin(store, { ...config, origin }),
    ).rejects.toThrow("Business login processing failed");
    expect(store.claimLogin).not.toHaveBeenCalled();
  });
});
