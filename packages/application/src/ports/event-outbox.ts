import type { AppEvent, AppEventData, AppEventType } from "@encorto/domain";

// Outbox de eventos en Mongo: api y worker solo se hablan por Mongo, así que
// quien cambia el estado publica aquí y /v1/events lo lee por cursor
// (docs/api/DECISIONS.md, D4). El push sale del worker leyendo el mismo outbox.

export type NewAppEvent<T extends AppEventType = AppEventType> = {
  [K in T]: {
    businessId: string;
    operatorId?: string;
    type: K;
    data: AppEventData[K];
  };
}[T];

export interface EventOutbox {
  /** Agrega el evento con un cursor creciente; devuelve el evento guardado. */
  publish(event: NewAppEvent, now: Date): Promise<AppEvent>;
  /**
   * Eventos del consultorio posteriores a `cursor` (null = solo el último
   * cursor, sin historial), visibles para esa operadora, en orden.
   * `cursor` es el último que devolvió; un cursor vencido (TTL) devuelve
   * `{ reset: true }` y el cliente recarga por REST.
   */
  since(
    businessId: string,
    operatorId: string,
    cursor: string | null,
    limit: number,
  ): Promise<{ events: AppEvent[]; cursor: string; reset?: boolean }>;
  /**
   * Para el sondeador del api: eventos de todos los consultorios posteriores
   * a `cursor`, en orden de cursor (null = solo la cabeza actual, sin
   * eventos). Puede devolver huecos (cursores confirmados fuera de orden);
   * quien lee decide cuánto esperar. El cursor es el `seq` en decimal con
   * ceros a la izquierda (12 dígitos), comparable como texto.
   */
  tail(
    cursor: string | null,
    limit: number,
  ): Promise<{ events: AppEvent[]; cursor: string }>;
  /** Para el worker de push: reclama eventos sin notificar, una vez. */
  claimForPush(now: Date, limit: number): Promise<AppEvent[]>;
}
