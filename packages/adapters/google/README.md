# @encorto/adapter-google

> OAuth de Google Calendar y la lista de herramientas permitidas de su servidor MCP (leer, y crear citas solo tras aprobación). OAuth por REST directo, sin SDK. El cifrado de tokens vive en [`adapter-cipher`](../cipher/README.md).

**Capa:** adaptador · **Depende de:** `@encorto/application` (puertos `OAuthProvider`, `ConnectedSkill`) · **Contrato:** [Google](https://github.com/JustCarlos30/en-corto/blob/main/docs/tecnico/integrations/google.md) · **Decisión:** [0015](https://github.com/JustCarlos30/en-corto/blob/main/docs/tecnico/asistente/0015-conexiones-oauth.md)

| Export | Qué hace |
| --- | --- |
| [`createGoogleCalendarOAuth`](src/oauth.ts) | URL de consentimiento con PKCE `S256`, cambio de código, cuenta, refresco (`invalid_grant` → `"invalid"`) y revocación. |
| [`googleCalendarMcp`](src/mcp.ts) | Servidor MCP oficial con solo `list_events` (skill `calendario`), `search_events` (skill `calendario_buscar`) y `create_event` (pasos `Evento` aprobados, sin invitados). La respuesta se reduce a id, hora y título (80 caracteres). Decisión: [0018](https://github.com/JustCarlos30/en-corto/blob/main/docs/tecnico/asistente/0018-conexiones-mcp.md). |

Pruebas: [`src/index.test.ts`](src/index.test.ts) (transporte simulado; no llama a Google).
