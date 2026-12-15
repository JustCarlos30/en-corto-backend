// Edición del perfil de una cuenta activa (API v1, PATCH /me).
import type {
  Account,
  AccountBank,
  AccountProfile,
  BankStatus,
} from "./account-store.js";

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

/** Reintento del registro de la CLABE pedido desde la app (API v1). */
export interface BankRetryWriter {
  /**
   * Reemplaza `bank` por `next` solo si la cuenta sigue activa, con la misma
   * CLABE y titular, y su banco sigue en `expected.status` (null = sin
   * `bank`). Borra el reclamo y el motivo. null = la cuenta cambió.
   */
  retryBank(
    operatorId: string,
    expected: Pick<AccountProfile, "clabe" | "holder"> & {
      status: BankStatus | null;
    },
    next: AccountBank,
    now: Date,
  ): Promise<Account | null>;
}
