import { createHmac, timingSafeEqual } from "node:crypto";
import { type Headers, header } from "./http.js";

/** HMAC-SHA256 hex del cuerpo crudo, comparado en tiempo constante. */
export function validKapsoSignature(
  raw: Buffer,
  headers: Headers,
  secret: string,
): boolean {
  const signature = header(headers, "x-webhook-signature");
  if (!secret || !signature || !/^[a-fA-F0-9]{64}$/.test(signature))
    return false;
  return timingSafeEqual(
    createHmac("sha256", secret).update(raw).digest(),
    Buffer.from(signature, "hex"),
  );
}
