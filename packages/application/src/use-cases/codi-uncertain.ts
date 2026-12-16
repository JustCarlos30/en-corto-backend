/**
 * Margen tras el vencimiento de una solicitud CoDi en `unknown` (pey no
 * contestó claro al crearla) antes de darla por vencida: el webhook de un pago
 * llega en segundos, así que pasado esto sin pago ya no se va a pagar (D31).
 */
export const UNCERTAIN_GRACE_MS = 2 * 60_000;
