// Avisa en consola como máximo una vez por minuto y señal (sin detalles).
export function throttledSignal<Signal extends string>() {
  const lastSignal = new Map<Signal, number>();
  return (name: Signal, at: Date) => {
    const previous = lastSignal.get(name);
    if (previous !== undefined && at.getTime() - previous < 60_000) return;
    lastSignal.set(name, at.getTime());
    console.warn(name);
  };
}
