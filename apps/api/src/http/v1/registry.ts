import { agendaOperations } from "./routes/agenda.js";
import { authOperations } from "./routes/auth.js";
import { chargesOperations } from "./routes/charges.js";
import { chatOperations } from "./routes/chat.js";
import { connectionsOperations } from "./routes/connections.js";
import { devicesOperations } from "./routes/devices.js";
import { eventsOperations } from "./routes/events.js";
import { meOperations } from "./routes/me.js";
import { memoryOperations } from "./routes/memory.js";
import { notificationsOperations } from "./routes/notifications.js";
import { patientsOperations } from "./routes/patients.js";
import { paymentsOperations } from "./routes/payments.js";
import { plansOperations } from "./routes/plans.js";
import { signupOperations } from "./routes/signup.js";
import { soulOperations } from "./routes/soul.js";
// Registro de todas las operaciones /v1. Agregar un recurso = un archivo en
// routes/ + una línea aquí + su path en docs/api/openapi.yaml (contract.test.ts).
import type { V1Operation } from "./types.js";

export const V1_OPERATIONS: readonly V1Operation[] = [
  ...authOperations,
  ...signupOperations,
  ...meOperations,
  ...chargesOperations,
  ...plansOperations,
  ...chatOperations,
  ...paymentsOperations,
  ...patientsOperations,
  ...agendaOperations,
  ...memoryOperations,
  ...soulOperations,
  ...connectionsOperations,
  ...eventsOperations,
  ...devicesOperations,
  ...notificationsOperations,
];
