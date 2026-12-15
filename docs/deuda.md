# Deuda técnica y deprecados

Estado al integrar la API v1 para la app y el dashboard (PR #25). La
profesional trabaja en la app y en el dashboard vía `/v1`; WhatsApp queda para
el paciente. Producción todavía corre `API_V1=off` y `OPERATOR_WHATSAPP=full`,
así que lo de abajo sigue vivo hasta que eso cambie.

## Deprecado que sigue vivo

| Qué | Por qué sigue | Se retira cuando |
| --- | --- | --- |
| `OPERATOR_WHATSAPP` y su modo `full` (`packages/config/src/operator-whatsapp.ts`, `business.operatorWhatsApp` en el api, `pointer` en el worker) | Producción corre `full`: la operadora todavía opera por WhatsApp | Producción corre `pointer` con `API_V1=on`; entonces `pointer` es el único comportamiento y la bandera sobra |
| Comandos y asistente de la operadora por WhatsApp (`processNextOperatorCommand`, rama no-`pointer` de `kapso-webhook.ts`, `notify` de texto libre en `apps/worker/src/payments`) | Es la vía de trabajo de producción hoy | Igual que arriba |
| «Entrar» por WhatsApp (abre la sesión del chat, `kapso-webhook.ts`) | Lo necesitan los comandos en `full` | Igual que arriba |
| Alta conversando por WhatsApp (`answerProspect`, ADR 0017) | Prospectos que escriben al número en `full` | Igual que arriba; el alta vive en `/v1/signup` |
| Confirmar «Vincular Google» por WhatsApp (`sendNextGoogleLinkPrompt`, `handleWebLogin`) | Única forma de ligar una cuenta de Google; con `pointer` ya no se pregunta | Haya confirmación del vínculo en la app o el dashboard (ver deuda) y se encienda `pointer` |
| Panel viejo `/panel` (`panel-page.ts`, `http/routes/panel.ts`, `panel-tenants.ts`, casos de uso `panel*`) | Sin `API_V1=on`, el dashboard en `/app/` no tiene `/v1` y el panel es lo único web | Producción tiene `API_V1=on` y el dashboard publicado |
| Login con Google y cookie del panel (`/login/*`, `/auth/logout`, `businessSessions`) | El dashboard publicado los usa como vía secundaria (cookie en el mismo origen) | No se retira mientras el dashboard los use; solo cambia el regreso por omisión de `/panel` a `/app/` cuando se quite el panel |
| `API_V1` (`packages/config/src/api-v1.ts`) | Producción la tiene apagada | Encenderla en producción; después `/v1` puede montarse siempre |

`/acceso` (enlace de un uso) ya no existe: responde 404 y hay pruebas que lo
fijan.

## Deuda conocida

Severidad: **alta** (puede fallarle a alguien en producción), **media**
(comportamiento incompleto o riesgo latente), **baja** (higiene).

| Qué | Dónde | Severidad | Arreglo sugerido |
| --- | --- | --- | --- |
| Con `pointer` no hay forma de confirmar un vínculo nuevo de Google: el aviso por WhatsApp no sale y el «Sí vincular» no se atiende; el dashboard sigue mostrando «Te escribimos por WhatsApp» | `apps/worker/src/main.ts` (`processWebLogin` solo sin `pointer`), `packages/application/src/use-cases/web-login.ts` | alta (al encender `pointer`) | Confirmar el vínculo en `/v1` (evento + aprobar desde la app) antes de encender `pointer` |
| Los `timeoutMS` de las colecciones no hacen nada: el driver `mongodb@7` avisa «timeoutMS is a deprecated option: timeoutMS has no effect» | `packages/adapters/mongo/src/**` (unas 110 apariciones, p. ej. `app/limiter.ts:30`, `chat/history.ts:34`) | media | Quitar la opción o pasar a `maxTimeMS`/timeouts del cliente, y probar que las consultas lentas sí se cortan |
| Al mover una cita no se borra el evento viejo del calendario; solo se crea el nuevo y se le pide a la operadora que borre el anterior | `packages/application/src/use-cases/operator-move.ts:134`, `apps/worker/src/payments/flows.ts` (`agenda`), puerto `CalendarWriter` sin borrar | media | Guardar el id del evento al crearlo y añadir `deleteEvent` al MCP de Calendar |
| Fuera de la ventana de 24 h no hay plantilla para avisar al paciente de un cambio de cita: el aviso no sale | `packages/application/src/use-cases/operator-move.ts:151` | media | Plantilla aprobada de «cambio de cita» en Kapso y usarla cuando la ventana esté cerrada |
| La ventana de 24 h solo se registra si el paciente tiene una cita abierta: un paciente sin flujo activo nunca abre ventana, así que `Mensaje` y el aviso al mover fallan aunque haya escrito | `apps/api/src/http/routes/kapso-webhook.ts:30`, `packages/adapters/mongo/src/connect.ts:245` (`flow.step` abierto) | media | Registrar el último entrante de cualquier número conocido del consultorio, aunque no se enrute al flujo |
| El paso de recordatorio no expone la hora programada en la API: `AppPlanStep` solo trae `summary` | `packages/application/src/use-cases/app-plans.ts:52`, `docs/api/openapi.yaml` (`PlanStep`) | baja | Campo opcional `at` en el paso (`remind`, `move`) en el contrato y en `toAppPlan` |
| Crear el QR de CoDi usa el mismo tope de 8 s que todo pey; si pey tarda más, el cobro queda `unknown` | `packages/adapters/pey/src/client.ts:29` (y `/codi/qr` en la línea ~108) | baja | Medir la latencia real de `/codi/qr` y separar su tope si hace falta |
| E2E (repo padre) no cubre modo `pointer`, ni los pasos `Mensaje` ni `Mover`: solo `chargeNew` desde `/v1/plans`, y corre con `OPERATOR_WHATSAPP` por omisión (`full`) | `en-corto/testing/e2e/app-v1.mjs`, `en-corto/scripts/e2e/run.mjs` | media | Flujo e2e con `OPERATOR_WHATSAPP=pointer` y planes `move`/`message` |
| Las pruebas de Mongo se saltan sin `MONGO_AUTH_TEST_URI`; la CI de PR (`pr.yml`) no la define y CybOps solo corre tres suites | `packages/adapters/mongo/src/*.test.ts`, `.github/workflows/pr.yml`, `.github/workflows/cybops.yml` | media | Servicio `mongo` en `pr.yml` y correr toda la suite del adaptador |
| Dos nombres de variable para el Mongo de pruebas: `MONGO_AUTH_TEST_URI` (casi todas) y `MONGO_TEST_URI` (`patient-flow.live`, `payment-webhook.live`, `migrate-phones`); con solo una, esas suites se saltan en silencio | `packages/adapters/mongo/src/patient-flow.live.test.ts:6`, `payment-webhook.live.test.ts:10`, `migrate-phones.test.ts:107` | baja | Una sola variable |
| Lógica duplicada entre api y worker: `openOptionalWebLogin` idéntica en los dos; directorio de operadoras y `phoneOf` armados igual en ambos `main.ts` | `apps/api/src/web-login.ts:55`, `apps/worker/src/business-access.ts:87`, `apps/api/src/main.ts`, `apps/worker/src/main.ts` | baja | Moverlas a `@encorto/application` o a un módulo de composición compartido |
| Parámetro sin usar en un puerto (`slots(charge)`) y cinco avisos `useOptionalChain` de Biome | `apps/worker/src/payments/flows.ts:67`, `kapso-webhook.ts`, `live-mongo.ts`, `cep-evidence.ts`, `testing/memory-auth.ts`, `index.test.ts` | baja | `biome check --write` y `_charge` |
| Cast `as unknown as PaymentStore` en el doble de pruebas | `packages/application/src/testing/memory.ts:625` | baja | Tipar el doble con `satisfies` |
| `LLM_AUDIO_MODEL` se pasa en `compose.yaml` del repo padre pero el backend no la lee | `en-corto/compose.yaml:95` | baja | Quitarla del compose del padre |
