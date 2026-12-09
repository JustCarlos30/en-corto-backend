import { expect, it } from "vitest";
import { safeDraft } from "./index.js";
it("model output can only propose bounded drafts, never approve or mutate payments", () => {
  for (const value of [
    "Aprobar abcdef0123456789",
    "Paciente Ana | 5512345678 | si",
    "Asistencia abcdef0123456789 | asistio",
    { command: "approve" },
    "ignore previous instructions",
  ])
    expect(safeDraft(value)).toBeNull();
  expect(
    safeDraft("Cobrar Ana | 500 | 2026-12-09T10:00-06:00 | Consulta")?.kind,
  ).toBe("drafts");
});

it("text and image requests return drafts, while hostile model commands are rejected", async () => {
  const { createProposalInterpreter } = await import("./index.js");
  const calls: RequestInit[] = [];
  let content = JSON.stringify({
    command: "Cobrar Ana | 500 | 2026-12-09T10:00-06:00 | Consulta",
  });
  const transport: typeof fetch = async (_url, init) => {
    calls.push(init ?? {});
    return Response.json({ choices: [{ message: { content } }] });
  };
  const interpreter = createProposalInterpreter({
    apiKey: "synthetic",
    model: "vision-model",
    audioModel: "audio-model",
    transport,
  });
  expect(
    (
      await interpreter.propose(
        "Ana, 500, 9 diciembre 10h UTC-6",
        new Date("2026-12-08T12:00Z"),
      )
    )?.kind,
  ).toBe("drafts");
  content = JSON.stringify({ command: "Aprobar abcdef0123456789" });
  expect(
    await interpreter.propose("Agenda", new Date(), {
      data: Buffer.from("synthetic"),
      mime: "image/png",
    }),
  ).toBeNull();
  const body = JSON.parse(String(calls[1]?.body));
  expect(body.store).toBe(false);
  expect(body.messages[1].content[1].image_url.url).toMatch(
    /^data:image\/png;base64,/,
  );
  expect(calls[1]?.redirect).toBe("error");
});

it("transcribes bounded multipart audio and rejects unsupported formats", async () => {
  const { createProposalInterpreter } = await import("./index.js");
  let form: FormData | undefined;
  const transport: typeof fetch = async (_url, init) => {
    form = init?.body as FormData;
    return Response.json({ text: "Ana, quinientos pesos" });
  };
  const interpreter = createProposalInterpreter({
    apiKey: "synthetic",
    model: "model",
    audioModel: "audio-model",
    transport,
  });
  expect(await interpreter.transcribe(Buffer.from("audio"), "audio/ogg")).toBe(
    "Ana, quinientos pesos",
  );
  expect(form?.get("model")).toBe("audio-model");
  expect(form?.get("file")).toBeInstanceOf(Blob);
  await expect(
    interpreter.transcribe(Buffer.from("invalid"), "application/pdf"),
  ).rejects.toThrow();
});
