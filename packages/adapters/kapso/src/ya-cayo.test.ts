import { afterEach, describe, expect, it, vi } from "vitest";
import { createKapsoYaCayoSender } from "./index.js";

const options = {
  apiKey: "kapso-key",
  phoneNumberId: "123456",
  name: "ya_cayo",
  language: "es_MX",
};

afterEach(() => vi.unstubAllGlobals());

describe("plantilla «¡Ya cayó!»", () => {
  it("manda alias e importe como variables, sin teléfono del paciente", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const send = createKapsoYaCayoSender(options);
    expect(
      await send("5215511112222", { alias: "Ana\nLópez", amount: "$650.00" }),
    ).toBe("accepted");
    const body = JSON.parse(
      String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    );
    expect(body).toMatchObject({
      to: "5215511112222",
      type: "template",
      template: {
        name: "ya_cayo",
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "Ana López" },
              { type: "text", text: "$650.00" },
            ],
          },
        ],
      },
    });
  });

  it("4xx = rechazada (queda pendiente); 5xx o red = ambiguo", async () => {
    const send = createKapsoYaCayoSender(options);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 400 })),
    );
    expect(await send("5215511112222", { alias: "A", amount: "$1.00" })).toBe(
      "failed",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 502 })),
    );
    expect(await send("5215511112222", { alias: "A", amount: "$1.00" })).toBe(
      "unknown",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("net");
      }),
    );
    expect(await send("5215511112222", { alias: "A", amount: "$1.00" })).toBe(
      "unknown",
    );
  });

  it("valida la configuración", () => {
    expect(() =>
      createKapsoYaCayoSender({ ...options, name: "Ya Cayó" }),
    ).toThrow();
  });
});
