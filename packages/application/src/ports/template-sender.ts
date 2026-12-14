import type { TemplateName } from "@encorto/domain";

export interface TemplateSender {
  /** The adapter owns the single configured destination. */
  send(
    template: TemplateName,
  ): Promise<
    | { status: "accepted"; providerMessageId: string }
    | { status: "failed" | "unknown" }
  >;
}
