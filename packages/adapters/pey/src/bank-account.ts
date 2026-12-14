import type {
  BankCodiStatus,
  BankRegistrar,
  BankRegistration,
} from "@encorto/application";
import { readJson } from "./http.js";
import { idPattern } from "./shared.js";

// Cuentas receptoras en pey (OpenAPI https://docs.pey.mx/openapi.json):
// - POST /bank-account {alias, name, clabe, entity, taxId?} → 200 {id, codiStatus}
// - GET /bank-account/{id} → 200 {id, codiStatus, errorMessage?, …} | 404
// La cuenta nace `PENDING`; pey la registra con Banxico y pasa a `ACTIVE`
// (hasta 5 días hábiles) o `ERROR`. Solo `ACTIVE` puede ir como `bankAccountId`.
// pey no documenta llave de idempotencia: un POST sin respuesta es incierto.

const CODI: readonly BankCodiStatus[] = [
  "PENDING",
  "PROCESSING",
  "ACTIVE",
  "ERROR",
];

const codiStatus = (v: unknown): BankCodiStatus | undefined =>
  CODI.find((s) => s === v);

/** Tipo de error de pey en mayúsculas (`INVALID_CLABE`…); nunca el mensaje libre. */
async function errorType(response: Response): Promise<string | undefined> {
  try {
    const error = (await readJson(response)).error as
      | { type?: unknown }
      | undefined;
    return typeof error?.type === "string" &&
      /^[A-Z][A-Z0-9_]{1,40}$/.test(error.type)
      ? error.type
      : undefined;
  } catch {
    return undefined;
  }
}

export function createPeyBankRegistrar(options: {
  apiKey: string;
  transport?: typeof fetch;
}): BankRegistrar {
  if (!options.apiKey.trim()) throw new Error("Invalid PEY configuration");
  const transport = options.transport ?? fetch;
  // Mismas convenciones que el gateway de cobros: Bearer, sin redirecciones,
  // timeout de 8 s y JSON con tope de tamaño.
  const request = (path: string, body?: unknown) =>
    transport(`https://api.pey.mx${path}`, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return {
    async register(input: BankRegistration) {
      if (
        !/^\d{18}$/.test(input.clabe) ||
        !input.holder.trim() ||
        !input.alias.trim()
      )
        return { status: "rejected", reason: "INVALID_REQUEST" };
      let response: Response;
      try {
        response = await request("/bank-account", {
          alias: input.alias.slice(0, 255),
          name: input.holder.slice(0, 255),
          clabe: input.clabe,
          entity: input.entity,
        });
      } catch {
        // Timeout o red: no sabemos si pey la creó.
        return { status: "unknown" };
      }
      try {
        // 429 y 503: pey no procesó la petición, se puede repetir.
        if (response.status === 429 || response.status === 503)
          return {
            status: "retry",
            reason: (await errorType(response)) ?? `HTTP_${response.status}`,
          };
        if (response.status === 400 || response.status === 422)
          return {
            status: "rejected",
            reason: (await errorType(response)) ?? "INVALID_REQUEST",
          };
        // 401/403: la API key no puede registrar cuentas; no tiene caso
        // reintentar, la plataforma lo revisa.
        if (response.status === 401 || response.status === 403)
          return { status: "rejected", reason: `HTTP_${response.status}` };
        // 500 y cualquier otra cosa: pudo crearse.
        if (response.status !== 200 && response.status !== 201)
          return { status: "unknown" };
        const data = await readJson(response);
        const status = codiStatus(data.codiStatus);
        return typeof data.id === "string" && idPattern.test(data.id) && status
          ? { status: "registered", peyId: data.id, codiStatus: status }
          : { status: "unknown" };
      } catch {
        return { status: "unknown" };
      }
    },
    async lookup(peyId) {
      if (!idPattern.test(peyId)) return { status: "not_found" };
      try {
        const response = await request(`/bank-account/${peyId}`);
        if (response.status === 404) return { status: "not_found" };
        if (response.status !== 200)
          return {
            status: "retry",
            reason: (await errorType(response)) ?? `HTTP_${response.status}`,
          };
        const data = await readJson(response);
        const status = codiStatus(data.codiStatus);
        if (data.id !== peyId || !status)
          return { status: "retry", reason: "RESPUESTA_INVALIDA" };
        // `errorMessage` es texto libre de pey: no se guarda; queda el código.
        return status === "ERROR"
          ? { status: "found", codiStatus: status, reason: "CODI_ERROR" }
          : { status: "found", codiStatus: status };
      } catch {
        return { status: "retry", reason: "RED" };
      }
    },
  };
}
