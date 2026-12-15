// API_V1=on en el worker: antes de encender sus tareas (outbox, push, «¡Ya
// cayó!», chat de la app, códigos, cancelaciones) se abren sus colecciones. Si
// el usuario de Mongo aún no tiene permisos en alguna, se deja una línea de
// error clara y las tareas v1 quedan apagadas; los cobros, la conciliación de
// pey y el chat de WhatsApp siguen como sin API_V1.
import { storeFailure } from "@encorto/adapter-mongo";

type Opener = () => Promise<unknown>;

export type V1StoreOpeners = {
  openEventOutbox: Opener;
  openChargeRequests: Opener;
  openAppChat: Opener;
  openAppSessionStore: Opener;
  openDeviceStore: Opener;
  openOtpStore: Opener;
};

const STORES: readonly [keyof V1StoreOpeners, string, readonly string[]][] = [
  ["openEventOutbox", "el outbox de eventos", ["app_events", "app_counters"]],
  ["openChargeRequests", "los pedidos de cobros", ["app_charge_requests"]],
  [
    "openAppChat",
    "el chat de la app",
    ["chat_messages", "operator_chat_commands", "assistant_plans"],
  ],
  ["openAppSessionStore", "las sesiones de la app", ["app_sessions"]],
  ["openDeviceStore", "los dispositivos", ["app_devices"]],
  ["openOtpStore", "los códigos de la app", ["app_otp"]],
];

/** true si todas las colecciones de v1 abren; si no, una línea de error y false. */
export async function v1StoresReady(
  mongo: V1StoreOpeners,
  log: (line: string) => void = (line) => console.error(line),
): Promise<boolean> {
  for (const [open, store, collections] of STORES) {
    try {
      await mongo[open]();
    } catch (error) {
      log(
        `API v1 apagada en el worker: no se pudo abrir ${store} (colecciones ${collections.join(", ")}): ${storeFailure(error)}. Revisa que el usuario de Mongo del worker pueda leer, escribir y crear índices en esas colecciones. Push, «¡Ya cayó!» por la app, chat de la app y códigos quedan apagados; los cobros y la conciliación de pey siguen.`,
      );
      return false;
    }
  }
  return true;
}
