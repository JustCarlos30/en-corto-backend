# Deuda técnica y deprecados

Un solo enfoque: la profesional trabaja en la app y en el dashboard (`/v1`); el
WhatsApp del consultorio es para el paciente (D16). Ya no existen la bandera
`OPERATOR_WHATSAPP`, el modo `full` (comandos, asistente, «Entrar» y alta por
WhatsApp de la operadora) ni el panel viejo `/panel`. Lo que se conservó y lo
que falta está abajo.

**Requisito de despliegue.** Sin `API_V1=on` la operadora no tiene ninguna vía:
ni `/v1`, ni avisos por push/SSE (no hay outbox), ni panel, ni chat por
WhatsApp. Antes de desplegar estas imágenes, producción necesita `API_V1=on`,
la migración de teléfonos (`pnpm migrate:phones`, D12) y el dashboard
publicado en `/app/`.

## Lo que queda de WhatsApp para la operadora

| Qué | Por qué sigue | Se retira cuando |
| --- | --- | --- |
| Respuesta «la app está en…» una vez cada 24 h (`process-next-operator-command.ts`, `operator_chat_pointers`) | Es el comportamiento elegido para quien le escribe al número | No se retira |
| Adjuntar el XML del CEP por WhatsApp (documento con pie `CEP <id>`; `kapso-webhook.ts`, `apps/worker/src/payments/flows.ts` `evidence`, `cep-evidence.ts`) | No hay subida de CEP en `/v1`; es la única vía para adjuntar esa evidencia. Exige, como antes, una sesión web vigente de la operadora (la cookie de Entrar con Google; antes también valía «Entrar») | Exista `POST /v1/charges/{id}/evidence` (o similar) en la app y el dashboard |
| «¡Ya cayó!» por plantilla (`KAPSO_TEMPLATE_YA_CAYO`) y el código de acceso (`KAPSO_TEMPLATE_OTP`) | Plantillas aprobadas; no dependen de la ventana de 24 h | No se retiran |

## Deprecado que sigue vivo

| Qué | Por qué sigue | Se retira cuando |
| --- | --- | --- |
| `API_V1` (`packages/config/src/api-v1.ts`) | Producción la tiene apagada; quitarla obliga a montar `/v1` siempre (ver abajo) | Producción corre `API_V1=on` de forma estable |
| Campo `return` de `POST /login/start` | El dashboard manda `{ "return": "app" }`; se valida pero ya no cambia nada (siempre vuelve a `/app/`) | El dashboard deje de mandarlo |
| `GET /auth/me` | Lo usan como sonda de la cookie las pruebas del api y el e2e del repo padre (`testing/e2e/business-access.mjs`); el dashboard no lo llama | El e2e del padre deje de usarlo |
| A nivel de adaptador, sin uso en producción: `OperatorChatStore.signOut`, `templateUsage`/`usage` de la conexión, decodificación de comandos de operadora en Kapso (`operator-decoder.ts`, `GOOGLE_BUTTONS`, `PLAN_BUTTONS`) | La suite de seguridad de Mongo (`operator-chat.test.ts`, CybOps) y el decodificador los cubren; el webhook sigue decodificando para saber quién escribe | Se reescriba el decodificador para devolver solo remitente y CEP |
| Ramas de medios (audio, imagen) del intérprete (`apps/worker/src/payments/interpret.ts`) | El chat de la app solo manda texto; esas ramas venían del WhatsApp | El chat de la app acepte adjuntos, o se borren |

`/acceso` y `POST /auth/exchange` ya no existen (ADR 0020): responden 404 y hay
pruebas que lo fijan.

## Colecciones y variables que quedan huérfanas

No se borró ningún dato ni hay migraciones destructivas.

| Qué | Estado |
| --- | --- |
| `operator_chat_commands` | Sigue en uso: mensajes al número (respuesta «la app está en…» y CEP) y la cola del chat de la app (`channel: "app"`). Los documentos viejos con texto u operación se purgan solos (`purgeAt`) |
| `business_auth_requests` | Sigue en uso: sesiones de cookie de Entrar con Google. Ya no se crean sesiones por «Entrar» de WhatsApp |
| `web_login_requests` | Sigue en uso: `state`/PKCE de Entrar con Google y los enlaces de `/vincular` (TTL corto) |
| `web_identities` | Sigue en uso para las identidades activas. Ya no se crean vinculaciones `pending`; las que hubiera de antes vencen solas (`expiresAt`) |
| Variable `OPERATOR_WHATSAPP` | Ya no se lee (no estaba en `en-corto-infra`) |
| Variable `BUSINESS_CHAT_PHONE` | Ya no se lee; la sigue pasando `en-corto-infra/aws/runtime/environment.tf` y el `compose.yaml` del padre. Se puede quitar de ahí |

## Qué implicaría quitar `API_V1`

- `/v1` se montaría siempre: el api leería `readApiV1Config` en cada arranque
  (`APP_OTP_SECRET`, `API_CORS_ORIGINS`, `KAPSO_TEMPLATE_OTP` en live, etc.) y el
  worker `readWorkerV1Config` (outbox, push). Sin esas variables no arrancaría.
- El arranque tolerante (`v1Unavailable`/`v1StartupFailure`) dejaría de ser
  opcional: un fallo de Mongo en las colecciones de v1 tumbaría el api.
- Exige haber corrido antes la migración de teléfonos canónicos (D12,
  `pnpm migrate:phones`).
- Los avisos a la operadora (`payment.verified`, `patient.alert`) dependen del
  outbox, que solo existe con v1.

## Deuda conocida

Severidad: **alta** (puede fallarle a alguien en producción), **media**
(comportamiento incompleto o riesgo latente), **baja** (higiene).

| Qué | Dónde | Severidad | Arreglo sugerido |
| --- | --- | --- | --- |
| Pendiente: vincular Google desde una sesión con código. Hoy solo entran con Google las identidades ya vinculadas; una nueva vuelve a `/app/#login=no-vinculada` sin dejar nada pendiente. No existe en `/v1` una vía autenticada para vincular (Ajustes) | `packages/application/src/use-cases/web-login.ts` (`completeGoogleLogin`), `apps/api/src/http/routes/login.ts` | media | Endpoint en `/v1` (sesión OTP) que arranque el vínculo y lo cierre al volver de Google |
| El asistente de la app todavía ofrece «Vincular Google» y da un enlace a `/vincular` que ya no puede vincular una cuenta nueva; `WebLoginStore.propose`, `claimPrompt` y `answer` quedan sin uso en producción | `apps/worker/src/main.ts` (`linkGoogle`), `packages/application/src/use-cases/plan-from-message.ts:246`, `packages/adapters/mongo/src/web-login/store.ts` | baja | Quitar la herramienta del asistente o apuntarla al endpoint nuevo; luego borrar esos métodos |
| Adjuntar CEP solo por WhatsApp y solo con cookie de Google vigente; con sesión de la app (OTP) no basta | `apps/api/src/http/routes/kapso-webhook.ts`, `packages/application/src/use-cases/process-next-operator-command.ts` | media | Endpoint de evidencia en `/v1` |
| El e2e del repo padre (`node scripts/e2e/run.mjs --all`) usa «Entrar», «Salir», «Recordatorio», «Confirmación», «Uso» y cobros por el chat de WhatsApp; `testing/e2e/business-access.mjs` lleva la única cobertura e2e de pagos, webhook de pey, conciliación, «¡Ya cayó!» y BAJA | `en-corto/testing/e2e/business-access.mjs`, `support/operator-chat.mjs`, `scripts/e2e/run.mjs` | alta (bloquea el merge) | Reescribir esos flujos sobre `/v1` (planes `chargeNew`, `move`, `message`) y probar la respuesta «la app está en…» |
| Los `timeoutMS` de las colecciones no hacen nada: el driver `mongodb@7` avisa «timeoutMS is a deprecated option: timeoutMS has no effect» | `packages/adapters/mongo/src/**` (unas 110 apariciones, p. ej. `app/limiter.ts:30`, `chat/history.ts:34`) | media | Quitar la opción o pasar a `maxTimeMS`/timeouts del cliente, y probar que las consultas lentas sí se cortan |
| Al mover una cita no se borra el evento viejo del calendario; solo se crea el nuevo y se le pide a la operadora que borre el anterior | `packages/application/src/use-cases/operator-move.ts:134`, puerto `CalendarWriter` sin borrar | media | Guardar el id del evento al crearlo y añadir `deleteEvent` al MCP de Calendar |
| Fuera de la ventana de 24 h no hay plantilla para avisar al paciente de un cambio de cita: el aviso no sale | `packages/application/src/use-cases/operator-move.ts:151` | media | Plantilla aprobada de «cambio de cita» en Kapso y usarla cuando la ventana esté cerrada |
| La ventana de 24 h solo se registra si el paciente tiene una cita abierta: un paciente sin flujo activo nunca abre ventana, así que `Mensaje` y el aviso al mover fallan aunque haya escrito | `apps/api/src/http/routes/kapso-webhook.ts:30`, `packages/adapters/mongo/src/connect.ts` (`flow.step` abierto) | media | Registrar el último entrante de cualquier número conocido del consultorio, aunque no se enrute al flujo |
| El paso de recordatorio no expone la hora programada en la API: `AppPlanStep` solo trae `summary` | `packages/application/src/use-cases/app-plans.ts:55`, `docs/api/openapi.yaml` (`PlanStep`) | baja | Campo opcional `at` en el paso (`remind`, `move`) en el contrato y en `toAppPlan` |
| Crear el QR de CoDi usa el mismo tope de 8 s que todo pey; si pey tarda más, el cobro queda `unknown` | `packages/adapters/pey/src/client.ts:29` | baja | Medir la latencia real de `/codi/qr` y separar su tope si hace falta |
| Las pruebas de Mongo se saltan sin `MONGO_AUTH_TEST_URI`; la CI de PR (`pr.yml`) no la define y CybOps solo corre tres suites | `packages/adapters/mongo/src/*.test.ts`, `.github/workflows/pr.yml`, `.github/workflows/cybops.yml` | media | Servicio `mongo` en `pr.yml` y correr toda la suite del adaptador |
| Dos nombres de variable para el Mongo de pruebas: `MONGO_AUTH_TEST_URI` (casi todas) y `MONGO_TEST_URI` (`patient-flow.live`, `payment-webhook.live`, `migrate-phones`); con solo una, esas suites se saltan en silencio | `packages/adapters/mongo/src/patient-flow.live.test.ts:6`, `payment-webhook.live.test.ts:10`, `migrate-phones.test.ts:107` | baja | Una sola variable |
| Lógica duplicada entre api y worker: `openOptionalWebLogin` idéntica en los dos; directorio de operadoras y `phoneOf` armados igual en ambos `main.ts` | `apps/api/src/web-login.ts:55`, `apps/worker/src/business-access.ts:57`, `apps/api/src/main.ts`, `apps/worker/src/main.ts` | baja | Moverlas a `@encorto/application` o a un módulo de composición compartido |
| Parámetro sin usar en un puerto (`slots(charge)`) y avisos `useOptionalChain` de Biome | `apps/worker/src/payments/flows.ts:66`, `live-mongo.ts`, `cep-evidence.ts`, `testing/memory-auth.ts`, `index.test.ts` | baja | `biome check --write` y `_charge` |
| Cast `as unknown as PaymentStore` en el doble de pruebas | `packages/application/src/testing/memory.ts:625` | baja | Tipar el doble con `satisfies` |
| Textos al paciente o a la operadora que todavía dicen «Escribe Entrar» en ramas a las que ya solo llega el chat de la app | `apps/worker/src/payments/interpret.ts:23`, `cep-evidence.ts:49` | baja | Cambiar el texto a «vuelve a entrar en la app» |
| `LLM_AUDIO_MODEL` se pasa en `compose.yaml` del repo padre pero el backend no la lee | `en-corto/compose.yaml:95` | baja | Quitarla del compose del padre |
