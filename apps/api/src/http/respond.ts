import type { ServerResponse } from "node:http";

// Error HTTP controlado: el servidor solo expone el código, nunca el detalle.
export class HttpError extends Error {
  constructor(readonly status: number) {
    super("Request rejected");
  }
}

// Respuesta JSON con cabeceras defensivas comunes.
export function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

// Traduce cualquier fallo de una ruta a una respuesta genérica.
export function replyFailure(res: ServerResponse, error: unknown) {
  if (!res.headersSent) {
    const status = error instanceof HttpError ? error.status : 503;
    reply(res, status, {
      error: status === 503 ? "Service unavailable" : "Request rejected",
    });
  } else {
    res.end();
  }
}
