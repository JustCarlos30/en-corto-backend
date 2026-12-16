# Deuda técnica y deprecados

Un solo enfoque: la profesional trabaja en la app y en el dashboard (`/v1`); el
WhatsApp del consultorio es para el paciente (D16). Ya no existen la bandera
`OPERATOR_WHATSAPP`, el modo `full` (comandos, asistente, «Entrar» y alta por
WhatsApp de la operadora) ni el panel viejo `/panel`. Lo que se conservó y lo
que falta está abajo.

**Requisito de despliegue.** Sin `API_V1=on` la operadora no tiene ninguna vía:
ni `/v1`, ni avisos por push/SSE (no hay outbox), ni panel, ni chat por
WhatsApp. Producción ya corre con `API_V1=on`; cualquier despliegue nuevo con
operadoras la necesita, junto con la migración de teléfonos
(`pnpm migrate:phones`, D12) y el dashboard publicado en `/app/`.

## Lo que queda de WhatsApp para la operadora

| Qué | Por qué sigue | Se retira cuando |
| --- | --- | --- |
| Respuesta «la app está en…» una vez cada 24 h (`process-next-operator-command.ts`, `operator_chat_pointers`) | Es el comportamiento elegido para quien le escribe al número | No se retira |
| «¡Ya cayó!» por plantilla (`KAPSO_TEMPLATE_YA_CAYO`) | Plantilla aprobada; no depende de la ventana de 24 h. No sale a quien entró solo con Google (sin teléfono, D19) | No se retira |
| Código de acceso de preview (`POST /v1/auth/otp` y `/otp/verify` con `testCode`, `app_otp`, `APP_OTP_SECRET` en el api, topes `otp.*`) | Solo existe en preview: el E2E del repo padre entra así. En live responde 410 `otp_disabled`. El envío real por WhatsApp (paso del worker, remitente de Kapso, `KAPSO_TEMPLATE_OTP`) ya se borró | El E2E del padre entre con otra vía de prueba |

## Deprecado que sigue vivo

| Qué | Por qué sigue | Se retira cuando |
| --- | --- | --- |
| `API_V1` (`packages/config/src/api-v1.ts`) | Producción ya corre `API_V1=on`. La bandera sigue porque quitarla obliga a montar `/v1` siempre (ver abajo) | Se decida montar `/v1` siempre y se haga lo de «Qué implicaría quitar `API_V1`» |
| Campo `return` de `POST /login/start` | El dashboard manda `{ "return": "app" }`; se valida pero ya no cambia nada (siempre vuelve a `/app/`) | El dashboard deje de mandarlo |
| Decodificación de comandos de operadora en Kapso (`operator-decoder.ts`, `PLAN_BUTTONS`, `Operation` `kind: "media"`) | El webhook decodifica para saber quién escribe; el resultado siempre se vuelve el aviso «la app está en…» (D16). `OperatorChatStore.signOut`, `templateUsage`/`usage` y `createLoginDecoder` ya se borraron | Se reescriba el decodificador para devolver solo el remitente |
| Imagen en el adaptador LLM (`propose(…, image)`, `plan({ image })`) y origen `media` de los planes | Ningún caller pasa imagen desde que el intérprete solo lee texto. El origen `media` además sostiene la regla de `Mensaje` («rechazado si llegó en medios», D17), así que no se tocó | El chat de la app acepte adjuntos, o se borre junto con la regla, con pruebas |
| Entrar con correo para usuarios de prueba (`TEST_LOGIN_USERS`, `POST /v1/auth/password`, D23) | Nació porque el cliente OAuth de Google estaba en modo de prueba. Ya está publicado (cualquier cuenta de Google entra), así que solo sirve a quien evalúa sin cuenta de Google. | Ya se puede retirar: quitar la variable (la ruta responde 404) y, después, el código. |

`/acceso` y `POST /auth/exchange` ya no existen (ADR 0020): responden 404 y hay
pruebas que lo fijan. Tampoco `/auth/me`, `/auth/logout` (cookie), `/conectar`,
`/conectar.js` ni `POST /oauth/start`: `/v1` solo acepta bearer.

| Lo que deben seguir otros repos | Qué cambia |
| --- | --- |
| Dashboard (PR #13) | Borrar el «modo cookie» (`cookieSession.ts`, `cookieCapable`/`mode: "cookie"` en `AuthProvider`, ramas en `calendar.tsx` y `Ajustes.tsx`, `cookieLogouts` del mock): `GET /v1/me` con cookie ya es 401 y `POST /auth/logout` 404. El dashboard desplegado antes de #13 depende de la cookie: desplegar este backend junto con #13 |
| E2E del repo padre | `testing/e2e/operator-pointer.mjs` espera 401 de `GET /auth/me`; ahora es 404 |

## Colecciones y variables que quedan huérfanas

No se borró ningún dato ni hay migraciones destructivas.

| Qué | Estado |
| --- | --- |
| `operator_chat_commands` | Sigue en uso: mensajes al número (respuesta «la app está en…») y la cola del chat de la app (`channel: "app"`). Lo de WhatsApp ya no guarda operación ni `grantId`; los documentos viejos se purgan solos (`purgeAt`) |
| `business_auth_requests` | Ya no se usa: la sesión web por cookie (8 h), `/auth/me`, `/auth/logout` (cookie), `/conectar` y `POST /oauth/start` se borraron. El api y el worker ya no la leen ni le crean índices; los documentos viejos quedan (sesiones vencidas). Infra puede quitar los permisos y, cuando quiera, borrar la colección. `business_exchange_limits` (topes `AUTH_EXCHANGE_PER_*`) sigue en uso: limita los regresos de Entrar con Google |
| `web_login_requests` | Sigue en uso: `state`/PKCE de Entrar con Google y códigos de canje (`kind: "exchange"`, D19), TTL corto. Los enlaces viejos de «Vincular Google» (`kind: "link"`) ya no se leen y se purgan solos |
| `web_identities` | Sigue en uso para las identidades activas. Ya no se crean vinculaciones `pending`; las que hubiera de antes vencen solas (`expiresAt`) |
| Variable `OPERATOR_WHATSAPP` | Ya no se lee (no estaba en `en-corto-infra`) |
| Variable `BUSINESS_CHAT_PHONE` | Ya no se lee; la sigue pasando `en-corto-infra/aws/runtime/environment.tf` y el `compose.yaml` del padre. Se puede quitar de ahí |

## Qué implicaría quitar `API_V1`

- `/v1` se montaría siempre: el api leería `readApiV1Config` en cada arranque
  (`APP_OTP_SECRET`, `API_CORS_ORIGINS`, etc.) y el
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
| Una operadora fija por teléfono (`BUSINESS_OPERATOR_PHONES`) sin identidad de Google ya vinculada no puede entrar en live: Google solo la reconoce si su correo está en `BUSINESS_OPERATOR_EMAILS`, y eso crea otra operadora (otro `operatorId`, sin teléfono), no la del teléfono. Tampoco hay forma de que una cuenta abierta con Google agregue un teléfono (para «¡Ya cayó!» por WhatsApp) | `packages/application/src/use-cases/web-login.ts`, `apps/api/src/http/v1/compose/auth.ts` | media | Vincular Google a una operadora existente desde una sesión v1, y teléfono de contacto en el perfil |
| La app recibe el código por el esquema propio `encorto://login`: otra app que registre el mismo esquema y empiece ella misma el viaje con su reto podría quedarse con una sesión si la persona elige su cuenta en Google (D19) | `apps/api/src/http/routes/login.ts` | media | App Links / Universal Links (`https://…/login/app`) con `assetlinks.json` y `apple-app-site-association` |
| Tampoco hay forma de desvincular una cuenta de Google: «Desvincular Google» era por WhatsApp. Una identidad activa sigue sirviendo hasta que se quite a mano en `web_identities` | `packages/application/src/ports/web-login.ts` | media | Endpoint en `/v1` para desvincular (junto con el de vincular) |
| No hay forma de adjuntar el XML del CEP: se entraba por WhatsApp con la cookie del panel y las dos cosas se retiraron. Se borró todo lo que solo servía a eso (validador `@encorto/adapter-cep`, `cep-evidence.ts`, `PaymentStore.evidenceEvent`, descarga de medios de Kapso, `PAYMENT_RECEIVER_*`, `CEP_BANK_NAMES`, `KAPSO_MEDIA_HOSTS`). `evidence` se sigue leyendo en los cobros que ya lo tenían | `docs/api/openapi.yaml` (`Payment.evidence`) | media | Endpoint en `/v1` (p. ej. `POST /v1/charges/{id}/evidence`) que encole la validación para el worker (el api no escribe cobros); `PaymentStore.attachEvidence` se conservó (lo usa el E2E del padre y lo usará ese endpoint); recuperar el validador y `attachCepEvidence` del historial de git (commit «quitar el cep por whatsapp») |
| El e2e del repo padre (`node scripts/e2e/run.mjs --all`) usa «Entrar», «Salir», «Recordatorio», «Confirmación», «Uso» y cobros por el chat de WhatsApp; `testing/e2e/business-access.mjs` lleva la única cobertura e2e de pagos, webhook de pey, conciliación, «¡Ya cayó!» y BAJA | `en-corto/testing/e2e/business-access.mjs`, `support/operator-chat.mjs`, `scripts/e2e/run.mjs` | alta (bloquea el merge) | Reescribir esos flujos sobre `/v1` (planes `chargeNew`, `move`, `message`) y probar la respuesta «la app está en…» |
| No hay tope por operación en Mongo: el `timeoutMS` (sin efecto en `mongodb@7`, solo imprimía el aviso «timeoutMS has no effect» al arrancar) se quitó tal cual. Siguen los del cliente: `serverSelectionTimeoutMS`, `connectTimeoutMS` y `socketTimeoutMS` de 2 s | `packages/adapters/mongo/src/live-mongo.ts` | baja | Si hace falta cortar consultas lentas en el servidor, `maxTimeMS` por operación, con prueba |
| Al mover o cancelar una cita no se mueve ni se borra su evento del calendario: el id ya se guarda (`Charge.calendar.eventId`, D37), pero el MCP de Calendar solo permite `create_event`. Al mover se crea el nuevo y se le pide a la operadora que borre el anterior; al cancelar el evento se queda, y un evento «(confirmada)» no pasa a «(pagada)» | `packages/application/src/use-cases/confirmed-calendar.ts`, `packages/adapters/google/src/mcp.ts`, puerto `CalendarWriter` sin actualizar ni borrar | media | Añadir `update_event`/`delete_event` a la lista permitida (ADR 0018) y usarlos con `calendar.eventId` |
| Fuera de la ventana de 24 h no hay plantilla para avisar al paciente de un cambio de cita: el aviso no sale | `packages/application/src/use-cases/operator-move.ts:151` | media | Plantilla aprobada de «cambio de cita» en Kapso y usarla cuando la ventana esté cerrada |
| Sin plantillas aprobadas (`KAPSO_TEMPLATE_CITA`, `KAPSO_TEMPLATE_CITA_RECORDATORIO`, `KAPSO_TEMPLATE_RECORDATORIO`), invitación, recordatorios y comprobante solo salen dentro de la ventana de 24 h (D20). Un recordatorio del día anterior que no salió no se reintenta; la operadora recibe `patient_unreachable` | `packages/application/src/use-cases/patient-channel.ts`, `patient-flow.ts` (`sendConfirmation`) | media | Que Meta apruebe las plantillas; si hace falta, reintentar el recordatorio cuando el paciente escriba antes de la cita |
| Un paciente dado de alta en varios consultorios que escribe sin cita abierta abre la ventana solo con el de su ficha más reciente (el número del negocio es uno solo) | `packages/adapters/mongo/src/connect.ts` (`patientBusiness`) | baja | Registrar la hora para cada consultorio donde está dado de alta |
| Dos nombres parecidos para recordatorios: `KAPSO_TEMPLATE_RECORDATORIO` (recordatorio de pago, `Recordar`) y `KAPSO_TEMPLATE_CITA_RECORDATORIO` (recordatorio del día anterior) | `packages/config/src/payments.ts` | baja | Documentarlos juntos o renombrar |
| El paso de recordatorio no expone la hora programada en la API: `AppPlanStep` solo trae `summary` | `packages/application/src/use-cases/app-plans.ts:55`, `docs/api/openapi.yaml` (`PlanStep`) | baja | Campo opcional `at` en el paso (`remind`, `move`) en el contrato y en `toAppPlan` |
| Crear el QR de CoDi usa el mismo tope de 8 s que todo pey; si pey tarda más, el cobro queda `unknown` | `packages/adapters/pey/src/client.ts:29` | baja | Medir la latencia real de `/codi/qr` y separar su tope si hace falta |
| Las pruebas de Mongo se saltan sin `MONGO_AUTH_TEST_URI`; la CI de PR (`pr.yml`) no la define y CybOps solo corre tres suites | `packages/adapters/mongo/src/*.test.ts`, `.github/workflows/pr.yml`, `.github/workflows/cybops.yml` | media | Servicio `mongo` en `pr.yml` y correr toda la suite del adaptador |
| Dos nombres de variable para el Mongo de pruebas: `MONGO_AUTH_TEST_URI` (casi todas) y `MONGO_TEST_URI` (`patient-flow.live`, `payment-webhook.live`, `migrate-phones`); con solo una, esas suites se saltan en silencio | `packages/adapters/mongo/src/patient-flow.live.test.ts:6`, `payment-webhook.live.test.ts:10`, `migrate-phones.test.ts:107` | baja | Una sola variable |
| Lógica duplicada entre api y worker: `openOptionalWebLogin` idéntica en los dos; directorio de operadoras y `phoneOf` armados igual en ambos `main.ts` | `apps/api/src/web-login.ts:55`, `apps/worker/src/business-access.ts:57`, `apps/api/src/main.ts`, `apps/worker/src/main.ts` | baja | Moverlas a `@encorto/application` o a un módulo de composición compartido |
| Parámetro sin usar en un puerto (`slots(charge)`) y avisos `useOptionalChain` de Biome | `apps/worker/src/payments/flows.ts:66`, `live-mongo.ts`, `cep-evidence.ts`, `testing/memory-auth.ts`, `index.test.ts` | baja | `biome check --write` y `_charge` |
| Cast `as unknown as PaymentStore` en el doble de pruebas | `packages/application/src/testing/memory.ts:625` | baja | Tipar el doble con `satisfies` |
| Textos al paciente o a la operadora que todavía dicen «Escribe Entrar» en ramas a las que ya solo llega el chat de la app | `apps/worker/src/payments/interpret.ts:23`, `cep-evidence.ts:49` | baja | Cambiar el texto a «vuelve a entrar en la app» |
| `LLM_AUDIO_MODEL` se pasa en `compose.yaml` del repo padre pero el backend no la lee | `en-corto/compose.yaml:95` | baja | Quitarla del compose del padre |
