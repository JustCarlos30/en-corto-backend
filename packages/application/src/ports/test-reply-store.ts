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
