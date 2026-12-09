import { createHash } from "node:crypto";
import { KAPSO_API } from "./http.js";

async function bytes(response: Response, max: number): Promise<Buffer> {
  if (!response.ok || !response.body) throw new Error("Media unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > max) throw new Error("Media too large");
      chunks.push(part.value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createMediaDownloader(options: {
  apiKey: string;
  phoneNumberId: string;
  hosts: readonly string[];
  transport?: typeof fetch;
}) {
  const transport = options.transport ?? fetch;
  const hosts = new Set(["api.kapso.ai", "app.kapso.ai", ...options.hosts]);
  return async (id: string, kind: "audio" | "image" | "document") => {
    if (
      !/^[A-Za-z0-9_-]{1,200}$/.test(id) ||
      !/^\d+$/.test(options.phoneNumberId)
    )
      throw new Error("Invalid media");
    const signal = AbortSignal.timeout(20000);
    const metadata = JSON.parse(
      (
        await bytes(
          await transport(
            `${KAPSO_API}/${id}?phone_number_id=${options.phoneNumberId}`,
            {
              headers: { "X-API-Key": options.apiKey },
              redirect: "error",
              signal,
            },
          ),
          65536,
        )
      ).toString("utf8"),
    );
    const url = new URL(metadata.url);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !hosts.has(url.hostname) ||
      /^\d/.test(url.hostname) ||
      url.hostname.includes(":")
    )
      throw new Error("Invalid media host");
    const mime = String(metadata.mime_type).split(";")[0] ?? "";
    const supported =
      kind === "audio"
        ? /^audio\/(ogg|mpeg|mp4|wav|webm|aac|amr)$/.test(mime)
        : kind === "image"
          ? ["image/jpeg", "image/png"].includes(mime)
          : [
              "application/xml",
              "text/xml",
              "text/plain",
              "application/octet-stream",
            ].includes(mime);
    if (!supported) throw new Error("Unsupported media");
    const data = await bytes(
      await transport(url, {
        headers: ["api.kapso.ai", "app.kapso.ai"].includes(url.hostname)
          ? { "X-API-Key": options.apiKey }
          : {},
        redirect: "error",
        signal,
      }),
      kind === "audio" ? 10_000_000 : kind === "image" ? 5_000_000 : 1_000_000,
    );
    if (typeof metadata.sha256 !== "string")
      throw new Error("Missing media checksum");
    const hash = createHash("sha256").update(data).digest();
    if (
      metadata.sha256 !== hash.toString("hex") &&
      metadata.sha256 !== hash.toString("base64")
    )
      throw new Error("Media checksum mismatch");
    return { data, mime };
  };
}
