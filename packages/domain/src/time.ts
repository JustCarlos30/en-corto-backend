// Validación de fechas ISO que acepta la operadora.

/** Día calendario real en formato AAAA-MM-DD. */
export function validDay(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  );
}

/** Instante ISO con zona horaria explícita y día válido. */
export function validInstant(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) &&
    validDay(value.slice(0, 10)) &&
    Number.isFinite(Date.parse(value))
  );
}
