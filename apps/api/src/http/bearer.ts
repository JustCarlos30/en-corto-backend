import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

// Compara el bearer en tiempo constante; sin token configurado nunca autoriza.
export function authorized(req: IncomingMessage, token: string | undefined) {
  if (!token) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(
    digest(req.headers.authorization ?? ""),
    digest(`Bearer ${token}`),
  );
}
