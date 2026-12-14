import { memoryOtp, otpDigest } from "@encorto/application";
import { describe, expect, it, vi } from "vitest";
import { composeOtpDelivery, otpStep } from "./app-auth.js";

const now = new Date("2026-12-14T18:00:00Z");
const SECRET = "s".repeat(32);

describe("envío de códigos (worker)", () => {
  it("manda los pedidos en cola y deja el digest verificable", async () => {
    const otp = memoryOtp();
    await otp.request("5511112222", now);
    await otp.request("5533334444", now);
    const send = vi.fn(async () => "accepted" as const);
    const step = otpStep({
      otp,
      sender: { send },
      secret: SECRET,
      now: () => now,
    });
    expect(await step()).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await step()).toBe(false);
    const [phone, code] = send.mock.calls[0] as unknown as [string, string];
    expect(
      await otp.verify(phone, otpDigest(SECRET, phone, code), now),
    ).toEqual({ status: "ok" });
  });

  it("no se arma en preview ni sin plantilla; exige APP_OTP_SECRET", async () => {
    const mongo = { openOtpStore: async () => memoryOtp() };
    const business = { phoneNumberId: "123", apiKey: "key" };
    const config = {
      otpSecret: SECRET,
      otpTemplate: { name: "codigo_app", language: "es_MX" },
    };
    expect(
      await composeOtpDelivery({ mongo, mode: "preview", business, config }),
    ).toBeUndefined();
    expect(
      await composeOtpDelivery({
        mongo,
        mode: "live",
        business,
        config: { otpSecret: SECRET },
      }),
    ).toBeUndefined();
    await expect(
      composeOtpDelivery({
        mongo,
        mode: "live",
        business,
        config: { ...config, otpSecret: "corto" },
      }),
    ).rejects.toThrow("APP_OTP_SECRET");
    expect(
      typeof (await composeOtpDelivery({
        mongo,
        mode: "live",
        business,
        config,
      })),
    ).toBe("function");
  });
});
