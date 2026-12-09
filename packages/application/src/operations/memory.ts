// Una memoria nunca afirma estados de dinero: el estado de un cobro sale solo
// de la conciliación con pey (ADR 0007). Evita «Ana ya pagó», «Ana paga $0».
const norm = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
const moneyState =
  /\b(pago|pagos|pagado|pagada|pagaron|abono|abonado|abonada|saldo|saldos|debe|deben|debia|adeudo|adeuda|adeudos|liquido|liquidado|liquidada|transfirio|transferencia|verificado|verificada|cayo|cobrado|cobrada|pendiente|exento|exenta|gratis|condonado|condonada|reembolso|descuento)\b/;
const zeroAmount =
  /\$\s*0+(?:[.,]0+)?(?!\d)|\b0+(?:[.,]0+)?\s*(?:pesos|mxn)\b|\bcero pesos\b|\bno (?:le )?cobr/;

/**
 * Motivo por el que un hecho no puede guardarse en memoria, o `null` si es válido.
 * Se aplica igual a `Recuerda …` de la operadora y a los pasos propuestos por el LLM.
 */
export function memoryProblem(subject: string, fact: string): string | null {
  const s = subject.trim();
  const f = fact.trim();
  if (s.length === 0 || s.length > 80 || f.length === 0 || f.length > 160)
    return "Usa Recuerda Sujeto | hecho (sujeto hasta 80 y hecho hasta 160 caracteres).";
  const text = norm(`${s} ${f}`);
  if (moneyState.test(text) || zeroAmount.test(text))
    return "La memoria no guarda pagos, saldos, adeudos ni descuentos: el estado de cada cobro solo sale de su conciliación con pey.";
  if (/[<>{}`]|https?:|www\./i.test(f))
    return "La memoria solo guarda texto simple, sin enlaces ni código.";
  return null;
}
