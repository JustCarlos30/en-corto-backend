import type {
  Account,
  AccountProfileWriter,
  BankRetryWriter,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";
import { isClabeTaken } from "./store.js";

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
      const update: Record<
        string,
        Record<string, unknown>
      > = typeof resetBank === "object"
        ? // CLABE reservada de su dueño (D22): `bank` completo, sin pey ni
          // `peyId` viejo (sus cobros van a la cuenta de la plataforma).
          { $set: { profile, bank: resetBank, updatedAt: now } }
        : {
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
          };
      const result = await accounts
        .updateOne(
          {
            _id: operatorId,
            mode,
            status: "activa",
            "profile.clabe": expected.clabe,
            "profile.holder": expected.holder,
          },
          update,
          { writeConcern: { w: "majority" } },
        )
        .catch((error: unknown) => {
          // Otra cuenta activa ganó esa CLABE (índice único, D22).
          if (isClabeTaken(error)) return "clabe_taken" as const;
          throw error;
        });
      if (result === "clabe_taken") return result;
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
        { writeConcern: { w: "majority" } },
      );
      if (result.matchedCount !== 1) return null;
      return get(operatorId);
    },
  };
}
