import { describe, expect, it } from "vitest";
import { createMcpClient, rpcMessage } from "./index.js";

const URL_ = "https://calendarmcp.googleapis.com/mcp/v1";
type Call = { url: string; init: RequestInit; body: Record<string, unknown> };

function server(
  reply: (body: Record<string, unknown>) => Response | undefined,
): { fn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fn: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url: String(url), init: init ?? {}, body });
    return reply(body) ?? new Response(null, { status: 202 });
  };
  return { fn, calls };
}

const initialized = (id: unknown, headers: Record<string, string> = {}) =>
  Response.json(
    {
      jsonrpc: "2.0",
      id,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
    },
    { headers },
  );

describe("cliente MCP", () => {
  it("inicializa, avisa y llama a la herramienta con el token, sin seguir redirecciones", async () => {
    const s = server((body) => {
      if (body.method === "initialize")
        return initialized(body.id, { "mcp-session-id": "sesion-1" });
      if (body.method === "tools/call")
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: '{"events":[]}' }] },
        });
      return undefined;
    });
    const result = await createMcpClient({ transport: s.fn }).callTool(
      URL_,
      "list_events",
      { pageSize: 10 },
      "access-token",
    );
    expect(result).toEqual({ text: '{"events":[]}', isError: false });
    expect(s.calls.map((c) => c.body.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/call",
    ]);
    expect(s.calls[2]?.body.params).toEqual({
      name: "list_events",
      arguments: { pageSize: 10 },
    });
    for (const call of s.calls) {
      const headers = call.init.headers as Record<string, string>;
      expect(headers.authorization).toBe("Bearer access-token");
      expect(call.init.redirect).toBe("error");
    }
    // La sesión que devuelve initialize viaja en las siguientes peticiones.
    expect(
      (s.calls[2]?.init.headers as Record<string, string> | undefined)?.[
        "mcp-session-id"
      ],
    ).toBe("sesion-1");
  });

  it("lee respuestas SSE y prefiere structuredContent", async () => {
    const s = server((body) => {
      if (body.method === "initialize") return initialized(body.id);
      if (body.method === "tools/call")
        return new Response(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { events: [1] }, content: [] } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      return undefined;
    });
    expect(
      await createMcpClient({ transport: s.fn }).callTool(
        URL_,
        "list_events",
        {},
        "t",
      ),
    ).toEqual({ text: '{"events":[1]}', isError: false });
  });

  it("un 401 o 403 del servidor es token rechazado, no un error genérico", async () => {
    const s = server(() => new Response("no", { status: 403 }));
    expect(
      await createMcpClient({ transport: s.fn }).callTool(URL_, "x", {}, "t"),
    ).toBe("unauthorized");
  });

  it("rechaza servidores sin https y respuestas demasiado grandes", async () => {
    const s = server(() => new Response("x".repeat(300_000)));
    const client = createMcpClient({ transport: s.fn });
    await expect(
      client.callTool("http://mcp.example/mcp", "x", {}, "t"),
    ).rejects.toThrow("https");
    await expect(client.callTool(URL_, "x", {}, "t")).rejects.toThrow(
      "too large",
    );
  });

  it("solo acepta el mensaje JSON-RPC con el id esperado", () => {
    expect(rpcMessage('{"jsonrpc":"2.0","id":3}', "application/json", 2)).toBe(
      null,
    );
    expect(
      rpcMessage(
        'data: {"jsonrpc":"2.0","method":"ping"}\n\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\n\n',
        "text/event-stream",
        2,
      ),
    ).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  });
});
