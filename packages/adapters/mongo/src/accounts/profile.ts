import type {
  Account,
  AccountProfileWriter,
  BankRetryWriter,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";

// Edición del perfil de una cuenta activa (API v1, PATCH /me).
export function accountProfileWriter(
  db: Db,
  mode: TestMode,
  /** Lectura de la cuenta ya escrita (la del AccountStore). */
  get: (operatorId: string) => Promise<Account | null>,
): AccountProfileWriter & BankRetryWriter {
  const accounts = db.collection<{ _id: string; mode: TestMode }>("accounts");
  return {
    async updateProfile(operatorId, expected, profile, resetBank, now) {
      // Solo si nadie cambió CLABE ni titular desde que se leyó: un cambio
      // concurrente no se pisa y el registro en pey no queda con datos viejos.
      const result = await accounts.updateOne(
        {
          _id: operatorId,
          mode,
          status: "activa",
          "profile.clabe": expected.clabe,
          "profile.holder": expected.holder,
        },
        {
          $set: {
            profile,
            updatedAt: now,
            // Cuenta nueva o titular nuevo: pey vuelve a registrarla.
            ...(resetBank ? { "bank.status": "por-registrar" } : {}),
          },
          // Un registro en curso de la CLABE vieja deja de valer (el worker
          // además filtra por CLABE al escribir el resultado).
          ...(resetBank
            ? {
                $unset: {
                  "bank.claim": "",
                  "bank.claimUntil": "",
                  "bank.nextAt": "",
                  "bank.attempts": "",
                  "bank.reason": "",
                  "bank.codiStatus": "",
                },
              }
            : {}),
        },
        { writeConcern: { w: "majority" }, timeoutMS: 2000 },
      );
      if (result.matchedCount !== 1) return null;
      return get(operatorId);
    },
    async retryBank(operatorId, expected, next, now) {
      // Reintento pedido desde la app: solo cambia el estado; el worker es
      // quien habla con pey. `$set: { bank }` borra reclamo, motivo e intentos.
      const result = await accounts.updateOne(
        {
          _id: operatorId,
          mode,
          status: "activa",
          "profile.clabe": expected.clabe,
          "profile.holder": expected.holder,
          ...(expected.status === null
            ? { bank: { $exists: false } }
            : { "bank.status": expected.status }),
        },
        { $set: { bank: next, updatedAt: now } },
        { writeConcern: { w: "majority" }, timeoutMS: 2000 },
      );
      if (result.matchedCount !== 1) return null;
      return get(operatorId);
    },
  };
}
