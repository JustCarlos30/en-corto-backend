import type { ChatTask } from "@encorto/application";
import { expect, it, vi } from "vitest";
import { createInterpreter } from "./interpret.js";
import type { PaymentPorts } from "./ports.js";

// Solo se ejercita la ruta del audio: sin propuesta, no se toca el resto de puertos.
function ports() {
  const propose = vi.fn(async () => null);
  const download = vi.fn();
  const value = {
    simulated: false,
    llm: { propose },
    download,
    now: () => new Date("2026-12-09T12:00Z"),
  } as unknown as PaymentPorts;
  return { value, propose, download };
}

const task = {} as ChatTask;
const allowed = async () => true;
const audio = {
  kind: "media" as const,
  mediaId: "media_1",
  mediaType: "audio" as const,
  caption: "",
};

it("uses Kapso's transcript for audio and never downloads the audio", async () => {
  const { value, propose, download } = ports();
  await createInterpreter(value)(
    { ...audio, transcript: "Ana, quinientos pesos" },
    task,
    allowed,
  );
  expect(propose).toHaveBeenCalledWith(
    "Ana, quinientos pesos",
    expect.any(Date),
    undefined,
  );
  expect(download).not.toHaveBeenCalled();
});

it("asks for text when the audio arrives without a transcript", async () => {
  const { value, propose, download } = ports();
  const reply = await createInterpreter(value)(audio, task, allowed);
  expect(reply).toMatch(/transcripción/);
  expect(propose).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
});
