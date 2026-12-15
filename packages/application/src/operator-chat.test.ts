import { describe, expect, it, vi } from "vitest";
import {
  CEP_NEEDS_SESSION,
  type ChatTask,
  processNextOperatorCommand,
} from "./index.js";

// El WhatsApp del consultorio es solo para pacientes: a una operadora (o a un
// número sin cita) se le contesta una vez por ventana dónde está la app.
function fixture(
  command: ChatTask["command"],
  options: { operator?: boolean; reserved?: boolean[] } = {},
) {
  const task: ChatTask = {
    command,
    operatorId: "op",
    id: "message",
    grantId: "bound",
  };
  const chat = {
    enqueue: vi.fn(),
    claim: vi.fn(async (): Promise<ChatTask | null> => task),
    authorized: vi.fn(async () => true),
    signOut: vi.fn(),
    finish: vi.fn(),
  };
  const reserved = [...(options.reserved ?? [true])];
  return {
    chat,
    hasOperator: () => options.operator ?? true,
    reply: vi.fn(),
    now: () => new Date("2026-12-07T12:00:00Z"),
    reserve: vi.fn(async () => reserved.shift() ?? false),
    operator: "La app está en https://empresa.example/app/",
    stranger: "Este número solo envía avisos de citas.",
  };
}

describe("WhatsApp de la operadora: solo «la app está en…»", () => {
  it("una operadora recibe una vez dónde está la app; nada se interpreta", async () => {
    for (const command of [
      "operacion",
      "ayuda",
      "salir",
      "uso",
      "recordatorio",
    ] as const) {
      const deps = fixture(command);
      expect(await processNextOperatorCommand(deps)).toBe(true);
      expect(deps.reply).toHaveBeenCalledTimes(1);
      expect(deps.reply).toHaveBeenCalledWith(
        "op",
        "message",
        "La app está en https://empresa.example/app/",
      );
      expect(deps.chat.authorized).not.toHaveBeenCalled();
      expect(deps.chat.signOut).not.toHaveBeenCalled();
      expect(deps.chat.finish).toHaveBeenCalledWith(
        "message",
        "done",
        deps.now(),
      );
    }
  });

  it("sin nada en la cola no hace nada", async () => {
    const deps = fixture("ayuda");
    deps.chat.claim.mockResolvedValueOnce(null);
    expect(await processNextOperatorCommand(deps)).toBe(false);
    expect(deps.reply).not.toHaveBeenCalled();
  });

  it("dentro de la ventana no contesta otra vez (sin bucles ni spam)", async () => {
    const deps = fixture("operacion", { reserved: [true, false, false] });
    await processNextOperatorCommand(deps);
    await processNextOperatorCommand(deps);
    await processNextOperatorCommand(deps);
    expect(deps.reserve).toHaveBeenCalledTimes(3);
    expect(deps.reply).toHaveBeenCalledTimes(1);
    expect(deps.chat.finish).toHaveBeenCalledTimes(3);
  });

  it("un número sin cuenta recibe un texto neutral", async () => {
    const deps = fixture("operacion", { operator: false });
    await processNextOperatorCommand(deps);
    expect(deps.reply).toHaveBeenCalledWith(
      "op",
      "message",
      "Este número solo envía avisos de citas.",
    );
  });

  it("si la respuesta falla, el comando no se vuelve a reclamar", async () => {
    const deps = fixture("ayuda");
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

describe("XML del CEP: lo único que todavía se procesa por WhatsApp", () => {
  const cep = {
    kind: "media" as const,
    mediaId: "media-1",
    mediaType: "document" as const,
    caption: "CEP 0123456789abcdef",
  };
  const withCep = (options: { operator?: boolean } = {}) => {
    const deps = fixture("operacion", options);
    deps.chat.claim.mockResolvedValue({
      command: "operacion",
      operatorId: "op",
      id: "message",
      grantId: "bound",
      operation: cep,
    });
    const evidence = vi.fn(async () => "CEP validado");
    return { ...deps, evidence };
  };

  it("con sesión web vigente lo adjunta y contesta el resultado", async () => {
    const deps = withCep();
    await processNextOperatorCommand(deps);
    expect(deps.evidence).toHaveBeenCalledTimes(1);
    expect(deps.reply).toHaveBeenCalledWith("op", "message", "CEP validado");
    expect(deps.reserve).not.toHaveBeenCalled();
  });

  it("sin sesión no lo procesa y dice cómo entrar", async () => {
    const deps = withCep();
    deps.chat.authorized.mockResolvedValue(false);
    await processNextOperatorCommand(deps);
    expect(deps.evidence).not.toHaveBeenCalled();
    expect(deps.reply).toHaveBeenCalledWith("op", "message", CEP_NEEDS_SESSION);
  });

  it("de un número sin cuenta es solo un mensaje más", async () => {
    const deps = withCep({ operator: false });
    await processNextOperatorCommand(deps);
    expect(deps.evidence).not.toHaveBeenCalled();
    expect(deps.reply).toHaveBeenCalledWith(
      "op",
      "message",
      "Este número solo envía avisos de citas.",
    );
  });
});
