import Anthropic from "@anthropic-ai/sdk";
import type { LlmBudget } from "@encorto/application";
import { createPlanner } from "./planner.js";
import {
  type DraftOperation,
  parseProposal,
  proposalRequest,
} from "./proposal.js";

// Interpreta texto (o la transcripción de un audio) e imágenes en borradores de cobro.

const imageTypes = ["image/jpeg", "image/png"] as const;
type ImageType = (typeof imageTypes)[number];

export function createProposalInterpreter(options: {
  apiKey: string;
  model: string;
  transport?: typeof fetch;
}) {
  const client = new Anthropic({
    apiKey: options.apiKey,
    timeout: 30_000,
    maxRetries: 1,
    ...(options.transport ? { fetch: options.transport } : {}),
  });
  return {
    /** Planner del asistente (ADR 0014); ver planner.ts. */
    plan: createPlanner(client, options.model),
    async propose(
      text: string,
      now: Date,
      image?: { data: Buffer; mime: string },
      /** D36: tope de la demo de la operadora; sin esto, sin tope. */
      budget?: LlmBudget,
    ): Promise<DraftOperation | null> {
      if (text.length > 4096) return null;
      if (
        image &&
        (!imageTypes.includes(image.mime as ImageType) ||
          image.data.length > 5_000_000)
      )
        return null;
      const request = proposalRequest(
        options.model,
        text,
        now,
        image && { data: image.data, mime: image.mime as ImageType },
      );
      if (budget && !(await budget.allow())) return null;
      const response = await client.messages.create(request);
      await budget?.record(response.usage).catch(() => undefined);
      return parseProposal(response);
    },
  };
}
