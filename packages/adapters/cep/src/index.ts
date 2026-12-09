import { officialVerdict } from "./banxico.js";
import {
  type ExpectedCep,
  matches,
  parseCep,
  validateExpected,
} from "./xml.js";
export type { ExpectedCep } from "./xml.js";

export type CepResult =
  | {
      status: "verified_evidence";
      source: "banxico_validator";
      sha256: string;
      cdaSha256: string;
      checkedAt: string;
      trackingKeyAuthenticated: false;
    }
  | { status: "mismatch" | "invalid_seal" | "unsupported_xml" | "unavailable" };

/** No acredita pagos ni decide conciliación: devuelve evidencia adicional. */
export function createCepVerifier(
  options: {
    transport?: typeof fetch;
    timeoutMs?: number;
    now?: () => Date;
  } = {},
) {
  const transport = options.transport ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)
    throw new Error("Invalid CEP timeout");
  return async (xml: string, expected: ExpectedCep): Promise<CepResult> => {
    validateExpected(expected);
    let cep: ReturnType<typeof parseCep>;
    try {
      cep = parseCep(xml);
    } catch {
      return { status: "unsupported_xml" };
    }
    if (!matches(cep, expected)) return { status: "mismatch" };
    try {
      const result = await officialVerdict(
        xml,
        `cep-${cep.sha256}.xml`,
        transport,
        timeoutMs,
      );
      if (result === "invalid") return { status: "invalid_seal" };
      if (result !== "valid") return { status: "unavailable" };
      return {
        status: "verified_evidence",
        source: "banxico_validator",
        sha256: cep.sha256,
        cdaSha256: cep.cdaSha256,
        checkedAt: (options.now ?? (() => new Date()))().toISOString(),
        // claveRastreo está en el XML, pero no en la cadena firmada de este perfil.
        trackingKeyAuthenticated: false,
      };
    } catch {
      return { status: "unavailable" };
    }
  };
}
