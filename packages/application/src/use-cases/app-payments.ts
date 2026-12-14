// API v1: pagos verificados. Solo cobros que pey confirmó y la conciliación
// marcó `verified`; una captura o un «ya pagué» nunca aparecen aquí.
import type {
  PaymentHistory,
  VerifiedPayment,
} from "../ports/patient-directory.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CHARGE_ID = /^[a-f0-9]{16}$/;

/**
 * Inicio de un día (AAAA-MM-DD) en hora de la Ciudad de México como instante
 * ISO. Desde 2022 México centro no tiene horario de verano: UTC−6 fijo.
 */
function startOfDay(day: string, plusDays = 0): string | null {
  if (!DAY.test(day)) return null;
  const at = new Date(`${day}T00:00:00.000-06:00`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== day)
    return null;
  return new Date(at.getTime() + plusDays * 86_400_000).toISOString();
}

/** Cursor opaco: base64url de `[verifiedAt, chargeId]` del último de la página. */
export function paymentCursor(
  p: Pick<VerifiedPayment, "verifiedAt" | "chargeId">,
) {
  return Buffer.from(JSON.stringify([p.verifiedAt, p.chargeId])).toString(
    "base64url",
  );
}

export function readPaymentCursor(
  cursor: string,
): { verifiedAt: string; chargeId: string } | null {
  if (cursor.length > 200 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [verifiedAt, chargeId] = value;
    if (
      typeof verifiedAt !== "string" ||
      typeof chargeId !== "string" ||
      !CHARGE_ID.test(chargeId) ||
      Number.isNaN(Date.parse(verifiedAt))
    )
      return null;
    return { verifiedAt, chargeId };
  } catch {
    return null;
  }
}

/**
 * Página de pagos verificados, más reciente primero. `from`/`to` son días
 * (inclusive) en hora de México. "invalid" si un parámetro no sirve.
 */
export async function listVerifiedPayments(
  history: PaymentHistory,
  options: {
    from: string | null;
    to: string | null;
    cursor: string | null;
    limit: number;
  },
) {
  const from = options.from === null ? undefined : startOfDay(options.from);
  const to = options.to === null ? undefined : startOfDay(options.to, 1);
  if (from === null || to === null) return "invalid" as const;
  if (from && to && from >= to) return "invalid" as const;
  const before =
    options.cursor === null ? undefined : readPaymentCursor(options.cursor);
  if (before === null) return "invalid" as const;
  const rows = await history.verified({
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(before ? { before } : {}),
    limit: options.limit + 1,
  });
  const items = rows.slice(0, options.limit);
  const last = items.at(-1);
  return {
    items: items.map((p) => ({
      chargeId: p.chargeId,
      alias: p.alias,
      amountMinor: p.amountMinor,
      concept: p.concept,
      verifiedAt: p.verifiedAt,
      ...(p.evidence
        ? {
            evidence: {
              sha256: p.evidence.sha256,
              checkedAt: p.evidence.checkedAt,
            },
          }
        : {}),
    })),
    nextCursor:
      rows.length > options.limit && last ? paymentCursor(last) : null,
  };
}
