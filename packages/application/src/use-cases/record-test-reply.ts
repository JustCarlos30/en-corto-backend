import type {
  IncomingTestReply,
  TestReplyStore,
} from "../ports/test-reply-store.js";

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
