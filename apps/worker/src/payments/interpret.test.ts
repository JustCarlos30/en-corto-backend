import type { ChatTask } from "@encorto/application";
import { expect, it, vi } from "vitest";
import { createInterpreter } from "./interpret.js";
import type { PaymentPorts } from "./ports.js";

// Sin propuesta no se toca el resto de puertos.
function ports() {
  const propose = vi.fn(async () => null);
  const value = {
    simulated: false,
    llm: { propose },
    now: () => new Date("2026-12-09T12:00Z"),
  } as unknown as PaymentPorts;
  return { value, propose };
}

const task = {} as ChatTask;
const allowed = async () => true;

it("pasa el texto del chat al intérprete", async () => {
  const { value, propose } = ports();
  await createInterpreter(value)(
    { kind: "proposal", text: "Ana, quinientos pesos" },
    task,
    allowed,
  );
  expect(propose).toHaveBeenCalledWith(
    "Ana, quinientos pesos",
    expect.any(Date),
  );
});

it("no procesa audio, fotos ni archivos (venían del WhatsApp de la operadora)", async () => {
  const { value, propose } = ports();
  for (const mediaType of ["audio", "image", "document"] as const) {
    const reply = await createInterpreter(value)(
      {
        kind: "media",
        mediaId: "media_1",
        mediaType,
        caption: "CEP 0123456789abcdef",
        transcript: "Ana, quinientos pesos",
      },
      task,
      allowed,
    );
    expect(reply).toMatch(/Solo puedo leer texto/);
  }
  expect(propose).not.toHaveBeenCalled();
});
