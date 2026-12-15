import { createHash } from "node:crypto";
import type {
  Account,
  AccountBank,
  AccountStore,
} from "../ports/account-store.js";

// Una CLABE, una cuenta (docs/api/DECISIONS.md, D22):
// - Una CLABE solo puede estar en una cuenta activa. Los borradores no
//   apartan nada: la CLABE se revisa al activar (`signup/confirm`) y al
//   cambiarla (`PATCH /v1/me`). En Mongo lo garantiza además un índice único
//   parcial sobre las cuentas activas.
// - La CLABE de la plataforma (la cuenta de pey por omisión) está reservada:
//   solo la acepta una cuenta cuyo correo verificado de Google está en
//   PLATFORM_CLABE_OWNER_EMAILS (`platformClabeOwner`, lo escribe el login).
//   A cualquier otra se le responde igual que a una CLABE ocupada.
// La CLABE, su hash y los correos nunca salen en el log ni en eventos.

/** Lo que la usuaria ve cuando la CLABE no se puede usar (409 `clabe_taken`). */
export const CLABE_TAKEN_MESSAGE =
  "Esa CLABE ya está registrada en otra cuenta. Si es tuya, escríbenos.";

/** PLATFORM_CLABE_SHA256: SHA-256 (hex en minúsculas) de la CLABE reservada. */
export type PlatformClabe = { sha256: string };

/** SHA-256 hex de una CLABE de 18 dígitos (para comparar con la reservada). */
export const clabeSha256 = (clabe: string) =>
  createHash("sha256").update(clabe, "utf8").digest("hex");

/**
 * `bank` de la cuenta del dueño con la CLABE reservada: esa CLABE ya es la
 * cuenta de pey por omisión, así que no se registra otra vez. `activa` sin
 * `peyId`: el worker no la reclama (solo toma `por-registrar`, `registrando`
 * y `pendiente`) y `receivingBankAccount` da undefined, o sea, sus cobros van
 * a la cuenta de la plataforma, que es esa misma CLABE.
 */
export const platformBank = (now: Date): AccountBank => ({
  status: "activa",
  updatedAt: now.toISOString(),
});

/**
 * ¿Puede esta cuenta usar esta CLABE?
 * - `taken`: otra cuenta activa ya la tiene, o es la reservada y la cuenta no
 *   es de sus dueños.
 * - `platform`: es la reservada y la cuenta es de un dueño (sin pey).
 * - `ok`: libre.
 */
export async function clabeVerdict(
  accounts: Pick<AccountStore, "clabeInUse">,
  account: Pick<Account, "operatorId" | "platformClabeOwner">,
  clabe: string,
  platform: PlatformClabe | undefined,
): Promise<"ok" | "platform" | "taken"> {
  const reserved =
    platform !== undefined && clabeSha256(clabe) === platform.sha256;
  if (reserved && account.platformClabeOwner !== true) return "taken";
  if (await accounts.clabeInUse(clabe, account.operatorId)) return "taken";
  return reserved ? "platform" : "ok";
}
