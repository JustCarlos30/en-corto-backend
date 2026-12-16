import type { PaymentStore } from "@encorto/application";
import type { Db } from "mongodb";
import { calendarOperations } from "./calendar.js";
import { chargeOperations } from "./charges.js";
import type { Scope } from "./documents.js";
import { eventOperations } from "./events.js";
import { evidenceOperations } from "./evidence.js";
import { flowOperations } from "./flow.js";
import { ensurePaymentIndexes, paymentCollections } from "./indexes.js";
import { lifecycleOperations } from "./lifecycle.js";
import { notificationOperations } from "./notifications.js";
import { patientOperations } from "./patients.js";
import { reminderOperations } from "./reminders.js";

// Compone el puerto PaymentStore para un negocio y modo concretos.
export async function openPaymentStore(
  db: Db,
  scope: Scope,
): Promise<PaymentStore> {
  const context = paymentCollections(db, scope);
  await ensurePaymentIndexes(context);
  return {
    ...patientOperations(context),
    ...chargeOperations(context),
    ...lifecycleOperations(context),
    ...eventOperations(context),
    ...notificationOperations(context),
    ...reminderOperations(context),
    ...evidenceOperations(context),
    ...flowOperations(context),
    ...calendarOperations(context),
  };
}
