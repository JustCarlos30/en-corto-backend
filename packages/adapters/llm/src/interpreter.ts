import { createOpenAiRequest } from "./client.js";
import {
  type DraftOperation,
  parseProposal,
  proposalRequest,
} from "./proposal.js";

// Interpreta audios e imágenes/texto en borradores de cobro.

const audioExtensions: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/webm": "webm",
};

export function createProposalInterpreter(options: {
  apiKey: string;
  model: string;
  audioModel: string;
  transport?: typeof fetch;
}) {
  const request = createOpenAiRequest(
    options.apiKey,
    options.transport ?? fetch,
  );
  return {
    async transcribe(data: Buffer, mime: string): Promise<string> {
      const form = new FormData();
      const extension = audioExtensions[mime];
      if (!extension || data.length > 10_000_000)
        throw new Error("Unsupported audio");
      form.set("model", options.audioModel);
      form.set("language", "es");
      form.set(
        "file",
        new Blob([new Uint8Array(data)], { type: mime }),
        `audio.${extension}`,
      );
      const result = (await request("audio/transcriptions", form)) as {
        text?: unknown;
      };
      if (typeof result.text !== "string" || result.text.length > 4096)
        throw new Error("Invalid transcript");
      return result.text;
    },
    async propose(
      text: string,
      now: Date,
      image?: { data: Buffer; mime: string },
    ): Promise<DraftOperation | null> {
      if (
        text.length > 4096 ||
        (image &&
          (!["image/jpeg", "image/png"].includes(image.mime) ||
            image.data.length > 5_000_000))
      )
        return null;
      return parseProposal(
        await request(
          "chat/completions",
          proposalRequest(options.model, text, now, image),
        ),
      );
    },
  };
}
