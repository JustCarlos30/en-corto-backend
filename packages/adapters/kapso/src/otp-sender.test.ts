import { afterEach, describe, expect, it, vi } from "vitest";
import { createKapsoOtpSender } from "./otp-sender.js";

const options = {
  apiKey: "key",
  phoneNumberId: "123456",
  language: "es_MX",
  template: "codigo_app",
};

afterEach(() => vi.unstubAllGlobals());

describe("Kapso OTP sender (transporte falso)", () => {
  it("manda la plantilla de autenticación con el código en cuerpo y botón", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect(
      await createKapsoOtpSender(options).send("5512345678", "123456"),
    ).toBe("accepted");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://api.kapso.ai/meta/whatsapp/v24.0/123456/messages",
    );
    expect(JSON.parse(String(init.body))).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "525512345678",
      type: "template",
      template: {
        name: "codigo_app",
        language: { code: "es_MX" },
        components: [
          { type: "body", parameters: [{ type: "text", text: "123456" }] },
          {
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: [{ type: "text", text: "123456" }],
          },
        ],
      },
    });
  });

  it("4xx es failed, 5xx o red es unknown, y no manda datos inválidos", async () => {
    const sender = createKapsoOtpSender(options);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 400 })),
    );
    expect(await sender.send("5512345678", "123456")).toBe("failed");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 502 })),
    );
    expect(await sender.send("5512345678", "123456")).toBe("unknown");
    const boom = vi.fn(async () => {
      throw new Error("red");
    });
    vi.stubGlobal("fetch", boom);
    expect(await sender.send("5512345678", "123456")).toBe("unknown");
    expect(await sender.send("55123", "123456")).toBe("failed");
    expect(await sender.send("5512345678", "12a456")).toBe("failed");
    expect(boom).toHaveBeenCalledTimes(1);
    expect(() =>
      createKapsoOtpSender({ ...options, template: "Mal Nombre" }),
    ).toThrow();
  });
});
