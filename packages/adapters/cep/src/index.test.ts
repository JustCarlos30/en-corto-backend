import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BANXICO } from "./banxico.js";
import { verdict } from "./banxico-html.js";
import { createCepVerifier, type ExpectedCep } from "./index.js";
import { MAX_XML_BYTES, parseCep } from "./xml.js";

const expected: ExpectedCep = {
  operationDate: "2026-12-08",
  amountMinor: 100,
  beneficiaryAccount: "000000000000000000",
  senderBank: "BBVA MEXICO",
  receiverBank: "BANAMEX",
  receiverBankCode: "40012",
  trackingKey: "PRUEBASINTETICAYACAYO",
};
const seal = Buffer.alloc(256).toString("base64");
const certificate = "00000100000100014853";
const chain = `||${["1", "08122026", "08122026", "120000", "40012", "BBVA MEXICO", "PRUEBA SINTETICA", "40", "000000000000000000", "XAXX010101000", "BANAMEX", "PRUEBA SINTETICA", "40", "000000000000000000", "XAXX010101000", "PRUEBA SIN PAGO", "0.00", "1.00", ...Array(24).fill("NA"), certificate].join("|")}||${seal}`;
// Totalmente sintético: jamás debe pasar una validación criptográfica real.
const xml = `<?xml version="1.0" encoding="UTF-8"?><SPEI_Tercero FechaOperacion="2026-12-08" Hora="12:00:00" ClaveSPEI="40012" claveRastreo="PRUEBASINTETICAYACAYO" sello="${seal}" numeroCertificado="${certificate}" cadenaCDA="${chain}"><Beneficiario BancoReceptor="BANAMEX" Nombre="PRUEBA SINTETICA" TipoCuenta="40" Cuenta="000000000000000000" RFC="XAXX010101000" Concepto="PRUEBA SIN PAGO" IVA="0.00" MontoPago="1.00"/><Ordenante BancoEmisor="BBVA MEXICO" Nombre="PRUEBA SINTETICA" TipoCuenta="40" Cuenta="000000000000000000" RFC="XAXX010101000"/></SPEI_Tercero>`;
const filename = `cep-${createHash("sha256").update(xml).digest("hex")}.xml`;
function html(valid: boolean, name = filename) {
  return `<table><thead><th>Total</th><th>V&aacute;lidos</th><th>Inv&aacute;lidos</th></thead><tbody><tr><td>1</td><td>${valid ? 1 : 0}</td><td>${valid ? 0 : 1}</td></tr></tbody></table><table id="comprobantesCEP"><thead><th>Archivo</th><th>Validez Sello Digital</th><th>Ver detalle</th></thead><tbody><tr><td>${name}</td><td>${valid ? "✓" : "X"}</td><td><button>Ver Detalle</button></td></tr></tbody></table>`;
}
function transport(body = html(true)) {
  return vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response("start", {
        headers: { "set-cookie": "JSESSIONID=synthetic; Secure; HttpOnly" },
      }),
    )
    .mockResolvedValueOnce(
      new Response(body, {
        headers: { "content-type": "text/html;charset=UTF-8" },
      }),
    );
}

describe("CEP: evidence, never payment authorization", () => {
  it.each(["35", "36"])(
    "supports the observed signed field layout for type %s",
    async (type) => {
      const input = xml.replace("||1|", `||${type}|`);
      const name = `cep-${createHash("sha256").update(input).digest("hex")}.xml`;
      expect(
        await createCepVerifier({ transport: transport(html(true, name)) })(
          input,
          expected,
        ),
      ).toMatchObject({
        status: "verified_evidence",
        trackingKeyAuthenticated: false,
      });
    },
  );
  it("binds signed fields and calls only the official origin with isolated session", async () => {
    const fetch = transport();
    const result = await createCepVerifier({
      transport: fetch,
      now: () => new Date("2026-12-08T19:00:00Z"),
    })(xml, expected);
    expect(result).toMatchObject({
      status: "verified_evidence",
      trackingKeyAuthenticated: false,
      checkedAt: "2026-12-08T19:00:00.000Z",
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      BANXICO,
      `${BANXICO}Validador`,
    ]);
    const request = fetch.mock.calls[1]?.[1];
    expect(request?.redirect).toBe("error");
    expect(request?.headers).toEqual({ cookie: "JSESSIONID=synthetic" });
    expect(
      (request?.body as FormData | undefined)?.get("file[0]"),
    ).toMatchObject({
      name: filename,
    });
    expect(JSON.stringify(result)).not.toContain(expected.beneficiaryAccount);
    expect(JSON.stringify(result)).not.toContain(seal);
  });
  it("returns explicit invalid seal only on an official negative verdict", async () => {
    expect(
      await createCepVerifier({ transport: transport(html(false)) })(
        xml,
        expected,
      ),
    ).toEqual({ status: "invalid_seal" });
  });
  it.each([
    { amountMinor: 101 },
    { beneficiaryAccount: "111111111111111111" },
    { operationDate: "2026-12-07" },
    { trackingKey: "OTROPAGO" },
    { receiverBankCode: "40002" },
    { senderBank: "OTRO BANCO" },
    { receiverBank: "OTRO BANCO" },
  ])(
    "rejects a receipt belonging to different expected data: %j",
    async (change) => {
      const fetch = transport();
      expect(
        await createCepVerifier({ transport: fetch })(xml, {
          ...expected,
          ...change,
        }),
      ).toEqual({ status: "mismatch" });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it.each([
    xml.replace('MontoPago="1.00"', 'MontoPago="2.00"'),
    xml.replace('FechaOperacion="2026-12-08"', 'FechaOperacion="2026-12-07"'),
    xml.replace('BancoReceptor="BANAMEX"', 'BancoReceptor="OTRO"'),
    xml.replace('Cuenta="000000000000000000"', 'Cuenta="111111111111111111"'),
    xml.replace("||1|", "||99|"),
    xml.replace("UTF-8", "ISO-8859-1"),
    xml.replace(
      "<SPEI_Tercero",
      '<!DOCTYPE x [<!ENTITY secret SYSTEM "file:///etc/passwd">]><SPEI_Tercero',
    ),
    xml.replace("</SPEI_Tercero>", "<Beneficiario/></SPEI_Tercero>"),
    xml.replace('Concepto="PRUEBA SIN PAGO"', 'Concepto="&lt;table&gt;"'),
    xml.replace('Hora="12:00:00"', 'Hora="12:00:00" Hora="13:00:00"'),
    "x".repeat(MAX_XML_BYTES + 1),
  ])(
    "rejects tampering, unsupported profiles and dangerous XML before network",
    async (input) => {
      const fetch = transport();
      expect(
        await createCepVerifier({ transport: fetch })(input, expected),
      ).toEqual({ status: "unsupported_xml" });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("unavailable service does not imply forged receipt", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValue(new Error("secret provider details"));
    expect(
      await createCepVerifier({ transport: fetch })(xml, expected),
    ).toEqual({ status: "unavailable" });
  });
  it("bounds a hung request and never retries it automatically", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("timeout")),
            { once: true },
          );
        }),
    );
    expect(
      await createCepVerifier({ transport: fetch, timeoutMs: 10 })(
        xml,
        expected,
      ),
    ).toEqual({ status: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([429, 500, 503])("treats HTTP %s as unavailable", async (status) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response("provider error", { status }));
    expect(
      await createCepVerifier({ transport: fetch })(xml, expected),
    ).toEqual({ status: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    "<h1>CAPTCHA</h1>",
    "<h1>Servicio no disponible</h1>",
    html(true, "otro.xml"),
    html(true) + html(true),
    html(true).replace("✓", "X"),
  ])("unknown HTML never counts as verified", async (response) => {
    expect(
      await createCepVerifier({ transport: transport(response) })(
        xml,
        expected,
      ),
    ).toEqual({ status: "unavailable" });
  });
  it("rejects oversized HTML", async () => {
    expect(
      await createCepVerifier({
        transport: transport("x".repeat(2 * 1024 * 1024 + 1)),
      })(xml, expected),
    ).toEqual({ status: "unavailable" });
  });
  it("does not interpret HTML hidden in comments or attributes as a verdict", () => {
    expect(verdict(`<!--${html(true)}-->`, filename)).toBe("unknown");
    expect(
      verdict('<div title="Total Válidos Inválidos 1 1 0"></div>', filename),
    ).toBe("unknown");
  });
  it("rejects non-integer money and invalid dates in trusted expectations", async () => {
    const verify = createCepVerifier({ transport: transport() });
    await expect(
      verify(xml, { ...expected, amountMinor: 1.01 }),
    ).rejects.toThrow("Invalid expected");
    await expect(
      verify(xml, { ...expected, operationDate: "2026-02-30" }),
    ).rejects.toThrow("Invalid expected");
  });
  it("uses signed-chain identity independently of XML whitespace to detect reuse upstream", () => {
    const a = parseCep(xml);
    const b = parseCep(xml.replace("/><Ordenante", "/>\n<Ordenante"));
    expect(a.sha256).not.toBe(b.sha256);
    expect(a.cdaSha256).toBe(b.cdaSha256);
  });
});
