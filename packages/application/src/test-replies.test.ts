import { describe, expect, it, vi } from "vitest";
import { type TestReplyStore, recordTestReply } from "./index.js";

const input = {
  scope: "scope-pseudonym",
  deliveryKey: "delivery-pseudonym",
  messageKey: "message-pseudonym",
  answer: "",
  sentAt: "2026-12-07T10:00:00.000Z",
  unexpected: "private metadata",
};
const receivedAt = "2026-12-07T10:01:00.000Z";

describe("recordTestReply", () => {
  it.each([
    [" CONFIRMO\n", "confirmo"],
    ["\tRePROGRAMAR ", "reprogramar"],
    ["confirmo", "confirmo"],
    ["confirmo!", "otra"],
    ["sí confirmo", "otra"],
    ["reprogramar mañana", "otra"],
    ["", "otra"],
    ["  ", "otra"],
    ["transferí $500, cita el lunes", "otra"],
  ])(
    "classifies %j as %s and persists only the allowlist",
    async (answer, choice) => {
      const record = vi
        .fn<TestReplyStore["record"]>()
        .mockResolvedValue("recorded");
      const latest = vi.fn<TestReplyStore["latest"]>();
      expect(
        await recordTestReply(
          { record, latest },
          { ...input, answer },
          receivedAt,
        ),
      ).toBe("recorded");
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith({
        scope: input.scope,
        deliveryKey: input.deliveryKey,
        messageKey: input.messageKey,
        choice,
        sentAt: input.sentAt,
        receivedAt,
      });
      expect(latest).not.toHaveBeenCalled();
    },
  );

  it("returns duplicates and propagates persistence failures", async () => {
    const record = vi
      .fn<TestReplyStore["record"]>()
      .mockResolvedValue("duplicate");
    const store = { record, latest: vi.fn<TestReplyStore["latest"]>() };
    expect(await recordTestReply(store, input, receivedAt)).toBe("duplicate");
    const error = new Error("Unavailable");
    record.mockRejectedValueOnce(error);
    await expect(recordTestReply(store, input, receivedAt)).rejects.toBe(error);
  });
});
