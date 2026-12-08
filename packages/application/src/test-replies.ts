export interface IncomingTestReply {
  scope: string;
  deliveryKey: string;
  messageKey: string;
  /** Transient classification input; never persisted. */
  answer: string;
  sentAt: string;
}

export interface TestReplySummary {
  choice: "confirmo" | "reprogramar" | "otra";
  sentAt: string;
  receivedAt: string;
}

export interface TestReplyStore {
  record(
    record: TestReplySummary & {
      scope: string;
      deliveryKey: string;
      messageKey: string;
    },
  ): Promise<"recorded" | "duplicate">;
  latest(scope: string): Promise<TestReplySummary | null>;
}

/** Records an observation only; does not change appointments or payments. */
export async function recordTestReply(
  store: TestReplyStore,
  input: IncomingTestReply,
  receivedAt: string,
): Promise<"recorded" | "duplicate"> {
  const answer = input.answer.trim().toLowerCase();
  return store.record({
    scope: input.scope,
    deliveryKey: input.deliveryKey,
    messageKey: input.messageKey,
    choice: answer === "confirmo" || answer === "reprogramar" ? answer : "otra",
    sentAt: input.sentAt,
    receivedAt,
  });
}
