# @yacayo/adapter-google

> OAuth de Google Calendar (solo lectura) y la skill `calendario`. REST directo, sin SDK. El cifrado de tokens vive en [`adapter-cipher`](../cipher/README.md).

**Capa:** adaptador · **Depende de:** `@yacayo/application` (puertos `OAuthProvider`, `ConnectedSkill`) · **Contrato:** [Google](../../../docs/integraciones/google.md) · **Decisión:** [0015](../../../docs/decisiones/0015-conexiones-oauth.md)

| Export | Qué hace |
| --- | --- |
| [`createGoogleCalendarOAuth`](src/oauth.ts) | URL de consentimiento con PKCE `S256`, cambio de código, cuenta, refresco (`invalid_grant` → `"invalid"`) y revocación. |
| [`calendarSkill`](src/calendar.ts) | Eventos de un día del calendario principal; títulos recortados a 80 caracteres y entregados como datos. |

Pruebas: [`src/index.test.ts`](src/index.test.ts) (transporte simulado; no llama a Google).
