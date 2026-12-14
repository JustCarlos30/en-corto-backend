import type { PaymentStore } from "@encorto/application";
import { options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// Recordatorios de cargos pendientes: programación única, reclamo y cierre.
export function reminderOperations({
  scope,
  charges,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "scheduleReminder" | "reminders" | "claimReminder" | "finishReminder"
> {
  return {
    async scheduleReminder(id, at) {
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              status: "pending",
              reminderState: { $exists: false },
            },
            { $set: { reminderAt: at, reminderState: "queued" } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async reminders(now) {
      return charges
        .find({
          ...scope,
          status: "pending",
          reminderState: "queued",
          reminderAt: { $lte: now.toISOString() },
        })
        .limit(20)
        .toArray();
    },
    async claimReminder(id, now) {
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              status: "pending",
              reminderState: "queued",
              reminderAt: { $lte: now.toISOString() },
            },
            { $set: { reminderState: "sending" } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async finishReminder(id, status) {
      await charges.updateOne(
        { _id: key(id), ...scope, reminderState: "sending" },
        { $set: { reminderState: status } },
        options,
      );
    },
  };
}
