// Fake en memoria del alma del equipo (D18), solo para pruebas.
import type { SoulInput, SoulStore, StoredSoul } from "../ports/soul-store.js";

export function memorySoulStore(
  initial: StoredSoul | null = null,
): SoulStore & { saved: () => StoredSoul | null } {
  let soul = initial;
  return {
    get: async () => (soul ? { ...soul } : null),
    save: async (input: SoulInput, operatorId: string, now: Date) => {
      soul = { ...input, updatedAt: now.toISOString(), updatedBy: operatorId };
      return { ...soul };
    },
    saved: () => soul,
  };
}
