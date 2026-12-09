import type { IncomingMessage } from "node:http";
import { HttpError } from "./respond.js";

export const BODY_LIMIT = 2048;
export const WEBHOOK_BODY_LIMIT = 64 * 1024;

// Lee el cuerpo crudo exigiendo JSON y cortando al superar el límite.
export async function readRawBody(
  req: IncomingMessage,
  limit: number,
): Promise<Buffer> {
  if (
    req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json"
  ) {
    throw new HttpError(415);
  }
  return new Promise<Buffer>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        reject(new HttpError(413));
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => reject(new HttpError(400)));
    req.on("aborted", () => reject(new HttpError(400)));
  });
}

// Cuerpo JSON pequeño para endpoints no firmados.
export async function readBody(req: IncomingMessage): Promise<unknown> {
  const body = await readRawBody(req, BODY_LIMIT);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400);
  }
}
