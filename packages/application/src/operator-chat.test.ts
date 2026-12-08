import { describe, expect, it, vi } from "vitest";
import { type ChatTask, processNextOperatorCommand } from "./operator-chat.js";

function fixture(command: ChatTask["command"]) {
  const task: ChatTask = {
    command,
    operatorId: "op",
    id: "message",
    grantId: "bound",
  };
  const chat = {
    enqueue: vi.fn(),
    claim: vi.fn(async () => task),
    authorized: vi.fn(async () => true),
    signOut: vi.fn(),
    finish: vi.fn(),
  };
  const deps = {
    chat,
    mode: "live" as const,
    templates: {
      insert: vi.fn(),
      claim: vi.fn(),
      get: vi.fn(),
      finish: vi.fn(),
    },
    claimTemplate: vi.fn(async () => ({
      id: task.id,
      operatorId: "op",
      template: "recordatorio" as const,
      mode: "live" as const,
      status: "processing" as const,
      createdAt: "date",
      updatedAt: "date",
    })),
    sender: {
      send: vi.fn(async () => ({
        status: "accepted" as const,
        providerMessageId: "private",
      })),
    },
    hasPatient: true,
    hasOperator: () => true,
    usage: vi.fn(async () => ({
      templateRequests: 7,
      acceptedTemplates: 4,
      replies: 1,
    })),
    latestReply: vi.fn(async () => null),
    reply: vi.fn(),
    now: () => new Date("2026-12-07T12:00:00Z"),
  };
  return deps;
}

describe("órdenes de una operadora", () => {
  it("no divulga los contadores si se cerró sesión mientras se consultaban", async () => {
    const deps = fixture("uso");
    deps.chat.authorized.mockResolvedValueOnce(true).mockResolvedValue(false);
    await processNextOperatorCommand(deps);
    expect(deps.usage).toHaveBeenCalledOnce();
    expect(deps.reply).toHaveBeenCalledWith(
      "op",
      "message",
      expect.stringContaining("Entrar"),
    );
    expect(deps.reply).toHaveBeenCalledTimes(1);
    expect(deps.chat.finish).toHaveBeenCalledWith(
      "message",
      "denied",
      expect.any(Date),
    );
  });
  it("no envía al paciente si se revoca la autorización entre la solicitud y el envío", async () => {
    const deps = fixture("recordatorio");
    deps.chat.authorized.mockResolvedValueOnce(true).mockResolvedValue(false);
    await processNextOperatorCommand(deps);
    expect(deps.sender.send).not.toHaveBeenCalled();
    expect(deps.templates.finish).toHaveBeenCalledWith(
      "message",
      { status: "failed" },
      expect.any(String),
    );
  });
  it("un fallo del acuse a la operadora no repite una plantilla ya aceptada", async () => {
    const deps = fixture("recordatorio");
    deps.reply.mockRejectedValueOnce(new Error("transport"));
    await expect(processNextOperatorCommand(deps)).rejects.toThrow("comando");
    expect(deps.sender.send).toHaveBeenCalledTimes(1);
    expect(deps.templates.finish).toHaveBeenCalledWith(
      "message",
      { status: "accepted", providerMessageId: "private" },
      expect.any(String),
    );
    expect(deps.chat.finish).toHaveBeenCalledWith(
      "message",
      "unknown",
      expect.any(Date),
    );
  });
});
