import type { Charge, PaymentGateway } from "@encorto/application";
import { readJson } from "./http.js";
import { toTransaction } from "./mapping.js";
import { idPattern } from "./shared.js";

/** Motivo visible para la operadora cuando su CLABE aún no puede cobrar. */
export const OWN_ACCOUNT_PENDING =
  "CLABE_PENDIENTE: tu CLABE aún no está activa en pey";

/** Gateway HTTP de PEY: cobros CoDi push o QR y consulta de transacciones. */
export function createPeyGateway(options: {
  apiKey: string;
  /** Sin ID, pey usa la cuenta CoDi ligada a la API key. */
  bankAccountId?: string;
  /**
   * Cuenta propia del consultorio dueño del cobro (registrada y `ACTIVE` en
   * pey); undefined o error → `bankAccountId` (la cuenta de la plataforma).
   */
  bankAccountFor?: (charge: Charge) => Promise<string | undefined>;
  /**
   * BANK_ROUTING=required: sin cuenta propia activa (o si falla la consulta)
   * el cobro se rechaza sin llamar a pey; nunca cae en la de la plataforma.
   */
  requireOwnAccount?: boolean;
  transport?: typeof fetch;
}): PaymentGateway {
  if (
    !options.apiKey.trim() ||
    (options.bankAccountId !== undefined &&
      !idPattern.test(options.bankAccountId))
  )
    throw new Error("Invalid PEY configuration");
  const transport = options.transport ?? fetch;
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
  /** Cuenta destino; `blocked` = no hay a dónde cobrar (modo required). */
  const accountFor = async (
    charge: Charge,
  ): Promise<{ blocked: true } | { blocked: false; id?: string }> => {
    try {
      const own = await options.bankAccountFor?.(charge);
      if (own && idPattern.test(own)) return { blocked: false, id: own };
    } catch {
      console.error(
        options.requireOwnAccount
          ? "pey: no pude leer la cuenta del consultorio, no se cobra"
          : "pey: sin cuenta propia del consultorio, cobra la plataforma",
      );
    }
    if (options.requireOwnAccount) return { blocked: true };
    return options.bankAccountId
      ? { blocked: false, id: options.bankAccountId }
      : { blocked: false };
  };
  return {
    async create(charge) {
      const started = Date.now();
      const log = (outcome: string) =>
        diagnose("codi.pn", charge.id, outcome, started);
      if (
        charge.status !== "sending" ||
        !charge.approvedAt ||
        !/^\d{10}$/.test(charge.patient.phone) ||
        !Number.isSafeInteger(charge.amountMinor) ||
        charge.amountMinor < 1 ||
        charge.amountMinor > 100_000_000
      )
        return { status: "rejected" };
      const target = await accountFor(charge);
      if (target.blocked) {
        log("rejected own_account_pending");
        return { status: "rejected", reason: OWN_ACCOUNT_PENDING };
      }
      const bankAccountId = target.id;
      try {
        const response = await request("/codi/pn", {
          amount: charge.amountMinor / 100,
          phoneNumber: charge.patient.phone,
          concept: charge.concept,
          expiration: 600,
          ...(bankAccountId ? { bankAccountId } : {}),
          numRef: String(
            Number.parseInt(charge.id.slice(0, 8), 16) % 10_000_000,
          ),
          metadata: { chargeId: charge.id },
        });
        if ([400, 401, 403, 429].includes(response.status)) {
          const reason = await rejection(response);
          // Sin datos del paciente: solo el código HTTP y el tipo de error.
          console.error(
            `pey rechazó el cobro: HTTP ${response.status}${reason ? ` ${reason.split(":")[0]}` : ""}`,
          );
          return reason
            ? { status: "rejected", reason }
            : { status: "rejected" };
        }
        // Igual que el QR: 200 o 201; el cuerpo se valida abajo.
        if (response.status !== 200 && response.status !== 201) {
          log(`unknown http=${response.status}`);
          return { status: "unknown" };
        }
        const data = await readJson(response);
        if (
          typeof data.transactionId === "string" &&
          idPattern.test(data.transactionId) &&
          typeof data.codiId === "string" &&
          /^\d{20}$/.test(data.codiId)
        ) {
          log(`accepted http=${response.status}`);
          return {
            status: "accepted",
            transactionId: data.transactionId,
            codiId: data.codiId,
            ...(bankAccountId ? { bankAccountId } : {}),
          };
        }
        log(`unknown http=${response.status} body=${shape(data)}`);
        return { status: "unknown" };
      } catch (error) {
        log(`unknown ${failure(error)}`);
        return { status: "unknown" };
      }
    },
    async createQr(charge) {
      const started = Date.now();
      const log = (outcome: string) =>
        diagnose("codi.qr", charge.id, outcome, started);
      if (
        charge.status !== "sending" ||
        !charge.approvedAt ||
        !Number.isSafeInteger(charge.amountMinor) ||
        charge.amountMinor < 1 ||
        charge.amountMinor > 100_000_000
      )
        return { status: "rejected" };
      const target = await accountFor(charge);
      if (target.blocked) {
        log("rejected own_account_pending");
        return { status: "rejected", reason: OWN_ACCOUNT_PENDING };
      }
      const bankAccountId = target.id;
      try {
        const response = await request("/codi/qr", {
          amount: charge.amountMinor / 100,
          concept: charge.concept.slice(0, 40),
          // Misma vigencia que el push; un QR vencido no se puede pagar.
          expiration: 600,
          generateImage: true,
          ...(bankAccountId ? { bankAccountId } : {}),
          numRef: String(
            Number.parseInt(charge.id.slice(0, 8), 16) % 10_000_000,
          ),
          metadata: { chargeId: charge.id },
        });
        if ([400, 401, 403, 429].includes(response.status)) {
          const reason = await rejection(response);
          console.error(`pey rechazó el QR: HTTP ${response.status}`);
          return reason
            ? { status: "rejected", reason }
            : { status: "rejected" };
        }
        if (response.status !== 201 && response.status !== 200) {
          log(`unknown http=${response.status}`);
          return { status: "unknown" };
        }
        // La imagen PNG viene en base64 dentro del JSON.
        const data = await readJson(response, 1_000_000);
        const image =
          typeof data.qrImage === "string" &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(data.qrImage)
            ? data.qrImage
            : null;
        if (
          typeof data.id === "string" &&
          /^[A-Za-z0-9]{6,40}$/.test(data.id)
        ) {
          log(`accepted http=${response.status} image=${image ? "yes" : "no"}`);
          return {
            status: "accepted",
            qrId: data.id,
            image,
            ...(bankAccountId ? { bankAccountId } : {}),
          };
        }
        log(`unknown http=${response.status} body=${shape(data)}`);
        return { status: "unknown" };
      } catch (error) {
        log(`unknown ${failure(error)}`);
        return { status: "unknown" };
      }
    },
    async get(id) {
      if (!idPattern.test(id)) return null;
      try {
        const response = await request(`/transaction/${id}`);
        if (!response.ok) return null;
        return toTransaction(id, await readJson(response));
      } catch {
        return null;
      }
    },
  };
}

/** «TIPO: mensaje» del error de pey, corto y sin números largos (teléfonos, CLABE). */
async function rejection(response: Response): Promise<string | undefined> {
  try {
    const error = (await readJson(response)).error as
      | { type?: unknown; message?: unknown }
      | undefined;
    const type = typeof error?.type === "string" ? error.type : "";
    const message = typeof error?.message === "string" ? error.message : "";
    const text = `${type}${type && message ? ": " : ""}${message}`
      .replace(/\d{6,}/g, "-")
      .replace(/[^\p{L}\p{N} .,:;_()'-]/gu, "")
      .replace(/\s+/g, " ")
      .slice(0, 160)
      .trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Una línea por solicitud CoDi para diagnosticar «se cobró pero dijimos que
 * no»: operación, los primeros 8 caracteres del cobro (id interno), resultado,
 * código HTTP y milisegundos. Nunca teléfono, importe ni el cuerpo.
 */
function diagnose(
  operation: string,
  chargeId: string,
  outcome: string,
  started: number,
) {
  console.log(
    `pey ${operation}: charge=${chargeId.slice(0, 8)} ${outcome} ms=${Date.now() - started}`,
  );
}

/** Por qué falló la llamada: timeout, red o respuesta ilegible (sin el mensaje crudo). */
function failure(error: unknown): string {
  const name =
    error instanceof Error && /^[\w.-]{1,40}$/.test(error.name)
      ? error.name
      : "Error";
  return name === "TimeoutError" || name === "AbortError"
    ? `error=${name} (timeout 8s)`
    : `error=${name}`;
}

/** Solo los nombres de las llaves de primer nivel, para ver si cambió la forma. */
function shape(data: Record<string, unknown>): string {
  return (
    Object.keys(data)
      .filter((k) => /^[\w-]{1,40}$/.test(k))
      .slice(0, 12)
      .join(",") || "vacío"
  );
}
