import type { TemplateName } from "@yacayo/domain";

export interface TemplateSender {
  /** The adapter owns the single configured destination. */
  send(
    template: TemplateName,
  ): Promise<
    | { status: "accepted"; providerMessageId: string }
    | { status: "failed" | "unknown" }
  >;
}
