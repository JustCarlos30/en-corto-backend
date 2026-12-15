import type {
  PatientInboxMessage,
  PatientReadReceipt,
  PatientSender,
} from "../ports/patient-sender.js";
import type { PaymentStore } from "../ports/payment-store.js";

// Palomitas azules y «escribiendo…» para el cliente que escribe (D28).
// Mejor esfuerzo: una falla nunca detiene ni hace fallar el flujo (el
// adaptador ya deja su línea de log sin datos personales).

type ReadDeps = {
  send: Pick<PatientSender, "markRead">;
  simulated: boolean;
};

/**
 * Mensaje que el flujo de cita va a contestar (ya con permiso revisado):
 * leído + «escribiendo…» hasta que salga la respuesta (o ~25 s).
 */
export async function markReadAndTyping(
  d: ReadDeps,
  message: Pick<PatientInboxMessage, "waMessageId">,
): Promise<void> {
  if (d.simulated || !message.waMessageId || !d.send.markRead) return;
  await d.send.markRead(message.waMessageId, true).catch(() => undefined);
}

/**
 * Mensaje que solo abrió la ventana de 24 h (nadie le contesta): solo leído,
 * sin «escribiendo…». Con BAJA (o sin permiso) no se marca nada. true si se
 * pidió el acuse.
 */
export async function markInboundRead(
  d: ReadDeps & { store: Pick<PaymentStore, "patients"> },
  receipt: Pick<PatientReadReceipt, "phone" | "waMessageId">,
): Promise<boolean> {
  if (d.simulated || !d.send.markRead) return false;
  try {
    const patient = (await d.store.patients(receipt.phone))[0];
    if (!patient?.consent) return false;
    await d.send.markRead(receipt.waMessageId, false);
    return true;
  } catch {
    return false;
  }
}
