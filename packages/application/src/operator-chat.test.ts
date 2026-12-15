import { describe, expect, it, vi } from "vitest";
import { type ChatTask, processNextOperatorCommand } from "./index.js";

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

describe("OPERATOR_WHATSAPP=pointer", () => {
  const pointerDeps = (
    command: ChatTask["command"],
    options: { operator?: boolean; reserved?: boolean[] } = {},
  ) => {
    const deps = fixture(command);
    const reserved = [...(options.reserved ?? [true])];
    const operation = vi.fn(async () => "no debería correr");
    const prospect = vi.fn(async () => "no debería correr");
    const typing = vi.fn(async () => {});
    return {
      ...deps,
      hasOperator: () => options.operator ?? true,
      operation,
      prospect,
      typing,
      pointer: {
        reserve: vi.fn(async () => reserved.shift() ?? false),
        operator: "La app está en https://empresa.example/app/",
        stranger: "Este número solo envía avisos de citas.",
      },
    };
  };

  it("una operadora recibe una vez dónde está la app; nada se interpreta", async () => {
    for (const command of [
      "operacion",
      "ayuda",
      "salir",
      "uso",
      "recordatorio",
    ] as const) {
      const deps = pointerDeps(command);
      expect(await processNextOperatorCommand(deps)).toBe(true);
      expect(deps.reply).toHaveBeenCalledTimes(1);
      expect(deps.reply).toHaveBeenCalledWith(
        "op",
        "message",
        "La app está en https://empresa.example/app/",
      );
      expect(deps.operation).not.toHaveBeenCalled();
      expect(deps.prospect).not.toHaveBeenCalled();
      expect(deps.typing).not.toHaveBeenCalled();
      expect(deps.chat.authorized).not.toHaveBeenCalled();
      expect(deps.chat.signOut).not.toHaveBeenCalled();
      expect(deps.claimTemplate).not.toHaveBeenCalled();
      expect(deps.sender.send).not.toHaveBeenCalled();
      expect(deps.usage).not.toHaveBeenCalled();
      expect(deps.chat.finish).toHaveBeenCalledWith(
        "message",
        "done",
        deps.now(),
      );
    }
  });

  it("dentro de la ventana no contesta otra vez (sin bucles ni spam)", async () => {
    const deps = pointerDeps("operacion", { reserved: [true, false, false] });
    await processNextOperatorCommand(deps);
    await processNextOperatorCommand(deps);
    await processNextOperatorCommand(deps);
    expect(deps.pointer.reserve).toHaveBeenCalledTimes(3);
    expect(deps.reply).toHaveBeenCalledTimes(1);
    expect(deps.chat.finish).toHaveBeenCalledTimes(3);
  });

  it("un número sin cuenta recibe un texto neutral, nunca al agente prospecto", async () => {
    const deps = pointerDeps("operacion", { operator: false });
    await processNextOperatorCommand(deps);
    expect(deps.prospect).not.toHaveBeenCalled();
    expect(deps.reply).toHaveBeenCalledWith(
      "op",
      "message",
      "Este número solo envía avisos de citas.",
    );
  });

  it("si la respuesta falla, el comando no se vuelve a reclamar", async () => {
    const deps = pointerDeps("ayuda");
    deps.reply.mockRejectedValueOnce(new Error("kapso"));
    await expect(processNextOperatorCommand(deps)).rejects.toThrow();
    expect(deps.chat.finish).toHaveBeenCalledWith(
      "message",
      "unknown",
      deps.now(),
    );
  });

  it("los textos apuntan a la app y no venden nada a un desconocido", async () => {
    const { operatorPointer, strangerPointer } = await import("./index.js");
    expect(operatorPointer("https://empresa.example")).toContain(
      "https://empresa.example/app/",
    );
    expect(operatorPointer()).not.toContain("undefined");
    expect(strangerPointer).toContain("BAJA");
    expect(strangerPointer).not.toMatch(/cuenta|prueba|precio/i);
  });
});
