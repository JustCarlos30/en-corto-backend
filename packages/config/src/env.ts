// Utilidades de lectura de variables de entorno; los errores nombran la variable.

export type Env = Readonly<Record<string, string | undefined>>;

/** Valor obligatorio, recortado y validado contra `pattern`. */
export function required(env: Env, key: string, pattern = /^\S+$/): string {
  const value = env[key]?.trim();
  if (!value || !pattern.test(value)) throw new Error(`Revisa ${key}`);
  return value;
}

/** Entero decimal en [min, max], con valor por defecto si no se define. */
export function integer(
  env: Env,
  key: string,
  fallback: number,
  min: number,
  max: number,
) {
  const text = env[key] ?? String(fallback);
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < min || n > max)
    throw new Error(`Revisa ${key}`);
  return n;
}
