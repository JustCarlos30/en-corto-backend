import { describe, expect, it } from "vitest";
import {
  isAppEventType,
  validAppToken,
  validChatText,
  validExpoPushToken,
  validOtpCode,
} from "./index.js";

describe("app v1 domain", () => {
  it("validates OTP codes, tokens and push tokens", () => {
    expect(validOtpCode("123456")).toBe(true);
    expect(validOtpCode("12345")).toBe(false);
    expect(validOtpCode(123456)).toBe(false);
    expect(validAppToken("a".repeat(43))).toBe(true);
    expect(validAppToken("a".repeat(42))).toBe(false);
    expect(validExpoPushToken("ExponentPushToken[abcdefghij12]")).toBe(true);
    expect(validExpoPushToken("token")).toBe(false);
  });

  it("validates chat text and event types", () => {
    expect(validChatText("hola")).toBe(true);
    expect(validChatText("   ")).toBe(false);
    expect(validChatText("x".repeat(2001))).toBe(false);
    expect(isAppEventType("payment.verified")).toBe(true);
    expect(isAppEventType("payment.claimed")).toBe(false);
  });
});
