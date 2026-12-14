// Edición del perfil de una cuenta activa (API v1, PATCH /me).
import type { Account, AccountProfile } from "./account-store.js";

export interface AccountProfileWriter {
  /**
   * Reemplaza el perfil solo si la cuenta sigue activa y su CLABE y titular
   * siguen siendo `expected` (sin pisar un cambio concurrente). Con
   * `resetBank`, `bank.status` vuelve a `por-registrar` en la misma escritura.
   * null = la cuenta cambió o ya no está activa.
   */
  updateProfile(
    operatorId: string,
    expected: Pick<AccountProfile, "clabe" | "holder">,
    profile: AccountProfile,
    resetBank: boolean,
    now: Date,
  ): Promise<Account | null>;
}
