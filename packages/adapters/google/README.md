# @yacayo/adapter-google

> OAuth de Google Calendar y la lista de herramientas permitidas de su servidor MCP (leer, y crear citas solo tras aprobación). OAuth por REST directo, sin SDK. El cifrado de tokens vive en [`adapter-cipher`](../cipher/README.md).

**Capa:** adaptador · **Depende de:** `@yacayo/application` (puertos `OAuthProvider`, `ConnectedSkill`) · **Contrato:** [Google](../../../docs/integraciones/google.md) · **Decisión:** [0015](../../../docs/decisiones/0015-conexiones-oauth.md)

| Export | Qué hace |
| --- | --- |
| [`createGoogleCalendarOAuth`](src/oauth.ts) | URL de consentimiento con PKCE `S256`, cambio de código, cuenta, refresco (`invalid_grant` → `"invalid"`) y revocación. |
| [`googleCalendar`](src/calendar.ts) + [`createGoogleCalendarRest`](src/calendar-rest.ts) | API REST de Calendar v3 con solo `list_events` (skill `calendario`), `search_events` (skill `calendario_buscar`) y `create_event` (pasos `Evento` aprobados, sin invitados). La respuesta se reduce a id, hora y título (80 caracteres). Decisión: [0018](../../../docs/asistente/0018-conexiones-mcp.md). |

Pruebas: [`src/index.test.ts`](src/index.test.ts) (transporte simulado; no llama a Google).
