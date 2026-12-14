import type { McpCaller, McpToolResult } from "@encorto/application";

// Cliente MCP mínimo sobre Streamable HTTP (ADR 0018), sin SDK: initialize,
// notifications/initialized y tools/call. Como los adaptadores REST: timeout,
// sin redirecciones, tope de tamaño y solo https. No lista herramientas: la
// lista permitida vive en el código de cada proveedor.

export type Transport = typeof fetch;

const PROTOCOL = "2025-06-18";
const MAX_BYTES = 262_144;
const TIMEOUT_MS = 10_000;

async function readCapped(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_BYTES) throw new Error("MCP response too large");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Mensaje JSON-RPC con ese id, venga como JSON o como eventos SSE. */
export function rpcMessage(
  raw: string,
  contentType: string,
  id: number,
): Record<string, unknown> | null {
  const parse = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  const candidates: unknown[] = [];
  if (contentType.includes("text/event-stream")) {
    for (const block of raw.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) candidates.push(parse(data));
    }
  } else {
    const body = parse(raw);
    candidates.push(...(Array.isArray(body) ? body : [body]));
  }
  for (const candidate of candidates) {
    const message = record(candidate);
    if (message?.jsonrpc === "2.0" && message.id === id) return message;
  }
  return null;
}

export function createMcpClient(
  options: { transport?: Transport; name?: string; version?: string } = {},
): McpCaller {
  const transport = options.transport ?? fetch;
  const clientInfo = {
    name: options.name ?? "en-corto",
    version: options.version ?? "1",
  };
  return {
    async callTool(url, tool, args, accessToken) {
      if (!url.startsWith("https://")) throw new Error("MCP URL must be https");
      let session: string | undefined;
      let protocol = PROTOCOL;
      const post = (body: unknown) =>
        transport(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${accessToken}`,
            "mcp-protocol-version": protocol,
            ...(session ? { "mcp-session-id": session } : {}),
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      const request = async (
        id: number,
        method: string,
        params: Record<string, unknown>,
      ) => {
        const response = await post({ jsonrpc: "2.0", id, method, params });
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel().catch(() => {});
          return "unauthorized" as const;
        }
        const raw = await readCapped(response);
        if (!response.ok) throw new Error(`MCP ${method} failed`);
        session ??= response.headers.get("mcp-session-id") ?? undefined;
        const message = rpcMessage(
          raw,
          response.headers.get("content-type") ?? "",
          id,
        );
        if (!message) throw new Error(`MCP ${method}: no response`);
        return message;
      };

      const init = await request(1, "initialize", {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo,
      });
      if (init === "unauthorized") return init;
      const negotiated = record(init.result)?.protocolVersion;
      if (typeof negotiated !== "string")
        throw new Error("MCP initialize failed");
      protocol = negotiated;
      const ack = await post({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      await ack.body?.cancel().catch(() => {});

      const called = await request(2, "tools/call", {
        name: tool,
        arguments: args,
      });
      if (called === "unauthorized") return called;
      const result = record(called.result);
      if (!result) return { text: "", isError: true };
      return toolText(result);
    },
  };
}

/** Prefiere structuredContent; si no, une los bloques de texto. */
function toolText(result: Record<string, unknown>): McpToolResult {
  const isError = result.isError === true;
  if (result.structuredContent !== undefined)
    return { text: JSON.stringify(result.structuredContent), isError };
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map(record)
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c?.text as string)
    .join("\n");
  return { text, isError };
}
