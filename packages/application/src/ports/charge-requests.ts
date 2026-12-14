// Pedidos de la app sobre un cobro que ejecuta el worker (API v1). El api no
// escribe `payment_charges` (rol de Atlas y prueba de contrato): encola el
// pedido aquí y el worker, que sí puede, lo ejecuta y deja el resultado.

export type ChargeRequestResult = "cancelled" | "conflict" | "not_found";

export type ChargeRequest = {
  id: string;
  kind: "cancel";
  chargeId: string;
  /** Quien pidió; `cancel` exige que sea quien preparó el cobro. */
  operatorId: string;
  status: "queued" | "processing" | "done";
  result?: ChargeRequestResult;
  createdAt: string;
};

/** Lado del api: encolar y consultar (por consultorio). */
export interface ChargeRequestQueue {
  /**
   * Encola la cancelación; si ya hay un pedido abierto para ese cobro y esa
   * operadora, devuelve ese mismo (idempotente).
   */
  enqueueCancel(request: {
    chargeId: string;
    operatorId: string;
    now: Date;
  }): Promise<ChargeRequest>;
  get(id: string): Promise<ChargeRequest | null>;
}

/** Lado del worker: reclamar uno a la vez y cerrar con su resultado. */
export interface ChargeRequestWorker {
  claim(now: Date): Promise<ChargeRequest | null>;
  finish(id: string, result: ChargeRequestResult, now: Date): Promise<void>;
}
