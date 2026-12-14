# @encorto/adapter-mcp

> Cliente MCP mínimo sobre Streamable HTTP para llamar herramientas de servidores remotos con el token de cada consultorio. Sin SDK.

**Capa:** adaptador · **Depende de:** `@encorto/application` (puerto `McpCaller`) · **Decisión:** [0018](https://github.com/JustCarlos30/en-corto/blob/main/docs/tecnico/asistente/0018-conexiones-mcp.md)

| Export | Qué hace |
| --- | --- |
| [`createMcpClient`](src/client.ts) | `initialize` → `notifications/initialized` → `tools/call`. Solo `https`, sin redirecciones, timeout de 10 s y tope de 256 KB. `401`/`403` → `"unauthorized"`. Prefiere `structuredContent`; si no, une los bloques de texto. |
| [`rpcMessage`](src/client.ts) | Extrae el mensaje JSON-RPC con un id, venga como JSON o como eventos SSE. |

No llama a `tools/list`: la lista de herramientas permitidas vive en cada proveedor (por ejemplo, [`adapter-google/src/mcp.ts`](../google/src/mcp.ts)).

Pruebas: [`src/index.test.ts`](src/index.test.ts) (transporte simulado; no llama a ningún servidor).
