// Importes en centavos de MXN.

/** Convierte un importe en pesos (máx. 2 decimales) a centavos; null si no es válido. */
export function moneyMinor(value: unknown): number | null {
  const text =
    typeof value === "number"
      ? String(value)
      : typeof value === "string"
        ? value.trim()
        : "";
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(text)) return null;
  const [units, decimals = ""] = text.split(".");
  const result = Number(units) * 100 + Number(decimals.padEnd(2, "0"));
  return Number.isSafeInteger(result) && result > 0 && result <= 100_000_000
    ? result
    : null;
}

/** Centavos a pesos con dos decimales, sin signo ni moneda. */
export function formatPesos(amountMinor: number): string {
  return (amountMinor / 100).toFixed(2);
}
