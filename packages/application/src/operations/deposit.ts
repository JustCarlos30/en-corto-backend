// Anticipo en porcentaje (D27): se calcula sobre el total de CADA cobro al
// prepararlo y se guarda en el cobro como `depositMinor`, así todo lo de
// después (opciones del cliente, monto en pey, comprobantes) no cambia.

/** Porcentaje máximo de anticipo que acepta el perfil. */
export const MAX_DEPOSIT_PERCENT = 90;

/** ¿Es un porcentaje de anticipo válido para el perfil (entero de 0 a 90)? */
export const validDepositPercent = (v: unknown): v is number =>
  typeof v === "number" &&
  Number.isInteger(v) &&
  v >= 0 &&
  v <= MAX_DEPOSIT_PERCENT;

/**
 * Anticipo en centavos = `percent` % de `totalMinor`, redondeado al peso más
 * cercano, mínimo $1 y estrictamente menor que el total. undefined si el
 * porcentaje no aplica (0 o fuera de rango) o si no queda menor que el total.
 */
export function percentDeposit(
  totalMinor: number,
  percent: number,
): number | undefined {
  if (!Number.isInteger(percent) || percent <= 0) return undefined;
  if (percent > MAX_DEPOSIT_PERCENT) return undefined;
  if (!Number.isSafeInteger(totalMinor) || totalMinor <= 0) return undefined;
  // Centavos × % / 100 = centavos; ÷ 100 = pesos. Enteros hasta el final.
  const pesos = Math.max(1, Math.round((totalMinor * percent) / 10_000));
  const minor = pesos * 100;
  return minor < totalMinor ? minor : undefined;
}
