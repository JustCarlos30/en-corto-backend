# API v1 · Decisiones

La app móvil (Expo) y el dashboard web (React) son canales completos, igual que
WhatsApp: alta, entrar, chat con el asistente, planes, cobros, pagos,
pacientes, memoria, alma del equipo, conexiones y push. El contrato es
[`openapi.yaml`](openapi.yaml); aquí está el porqué.

Reglas que no cambian por ser otro canal:

- **Nada que mueva dinero o le escriba a un paciente se ejecuta sin un plan
  aprobado.** El toque en «Aprobar» es la aprobación, pero pasa por los mismos
  casos de uso que el `Sí` de WhatsApp (`claimPlanSteps` +
  `executeAssistantOperation`). `POST /v1/plans` solo propone; sus pasos pasan por
  `parseOperation` y la misma lista permitida que el asistente.
- **Una captura o un «ya pagué» nunca cuenta.** `payment.verified` y
  `verifiedAt` solo salen de un pago confirmado por pey (webhook firmado +
  conciliación).
- **Aislamiento por consultorio.** El `businessId` sale del registro de
  operadoras (`deps.v1.operators.resolve`), nunca de algo que mande el cliente.
  Cada store se abre con `mongo.forBusiness(caller.businessId)`.
- **Tu cuenta de Google es tu cuenta (D19).** Se entra con Google; la
  identidad es el `sub` de Google, nunca el correo. No hay contraseña. El
  código por WhatsApp solo existe en preview (pruebas E2E con `testCode`).

## D1 · Tokens opacos guardados como digest

**Decisión.** Access token y refresh token son 32 bytes aleatorios en base64url
(43 caracteres). Mongo guarda solo su SHA-256 (`app_sessions`). Access: 15 min.
Refresh: 30 días, **rota en cada uso**; si llega un refresh ya canjeado se
revoca toda la familia (todas las rotaciones de ese inicio de sesión) y la app
debe pedir otro código. TTL index en `refreshExpiresAt`.

**Por qué no JWT.**

- Necesitamos revocar al instante: teléfono perdido, cuenta dada de baja,
  «cerrar sesión en otros dispositivos». Con JWT eso exige una lista negra en
  Mongo, que es la misma consulta que un token opaco pero con más piezas.
- Ya revalidamos a la operadora contra el registro en cada petición: la
  lectura a Mongo se hace igual.
- Mismo patrón que tenía la cookie del panel (ADR 0020, ya retirada): una sola
  forma de pensar las sesiones.
- Sin llaves de firma que rotar ni ataques de algoritmo; nada legible en el
  token.

El costo es una lectura por índice por petición; con el volumen esperado no
importa. El SHA-256 sin pimienta basta porque el token tiene 256 bits de
entropía (no hay fuerza bruta posible); el OTP sí lleva HMAC (D2).

**Alcances.** `signup` (teléfono verificado sin cuenta activa: solo `/signup`,
`/auth/logout`, `/auth/sessions`) y `operator`. Al confirmar el alta,
`AppSessionStore.promote` sube las sesiones `signup` a `operator` sin pedir otro
código.

**Cookie de sesión (retirada).** `/v1` aceptaba la cookie de 8 h que abría
Entrar con Google. Desde D19 el dashboard usa los tokens del canje, así que
`/v1` solo acepta bearer: la cookie, `/auth/me`, `/auth/logout` (cookie) y la
colección `business_auth_requests` ya no existen en el código.

**Entrar con Google desde el dashboard.** Lo que sigue es el comportamiento
anterior; desde D19 el callback solo deja un código de canje (sin cookie de
sesión). El dashboard (`/app/`) usa el mismo
login web de ADR 0020: `POST /login/start` con `{ "return": "app" }` (cualquier
otro valor es 400; `return` se acepta pero ya no cambia nada). `GET
/login/callback` vuelve siempre a `/app/` (sesión abierta) o
`/app/#login=<resultado>`, con `<resultado>` uno de `no-vinculada`,
`sin-verificar`, `vencido`, `error` o `limite`. No hay URL de
destino libre, así que no hay redirección abierta. `no-vinculada`: esa cuenta
de Google no está vinculada a ninguna operadora activa; el dashboard pide
entrar con teléfono y código. Ya no se emiten `revisa-whatsapp`, `codigo=`,
`sin-vincular` ni `ya-vinculada` (esta última solo salía de un enlace de
`/vincular`, que ya no existe). `POST /login/start` con `token` es 400. Antes había una cookie
`__Secure-encorto-login-return` para elegir entre `/app/` y `/panel`; con el
panel retirado ya no se pone.

## D2 · Código por WhatsApp con plantilla de autenticación

> **Reemplazada por D19 en live.** El código solo existe en preview (`testCode`,
> E2E del repo padre). El envío por WhatsApp desde el worker, la plantilla
> `KAPSO_TEMPLATE_OTP` y el reclamo de pedidos (`claim`) ya no existen; lo que
> sigue describe el diseño original.

**Decisión (original).** `POST /v1/auth/otp` encola el pedido; el worker genera un código de
6 dígitos, lo manda con una **plantilla de autenticación** de WhatsApp (categoría
*Authentication*, botón «copiar código») y guarda su HMAC-SHA256 con
`APP_OTP_SECRET`. Mismo patrón que el enlace de «Entrar» (`queueLogin` →
`claimLogin` → `issueLink`): el api no tiene credenciales para enviar y api y
worker solo se hablan por Mongo. Vigencia 5 min, 5 intentos, un código nuevo
invalida el anterior. La respuesta es 202 siempre, exista o no la cuenta.

- **Meta tiene que aprobar la plantilla** (`KAPSO_TEMPLATE_OTP`) antes de
  producción. Mientras no esté, el endpoint responde 503 `unavailable` en live.
- **Modo de prueba.** Solo con `TEMPLATE_TEST_MODE=preview`, el api genera el
  código él mismo, lo escribe en el log (teléfono enmascarado) y lo devuelve en
  `testCode`. En live nunca aparece en log ni en respuesta.
- **Desde D19 el código por WhatsApp ya no es una forma de entrar en live:**
  `POST /v1/auth/otp` y `POST /v1/auth/otp/verify` responden 410
  `otp_disabled` («Entra con Google.») sin leer el cuerpo ni contar topes. En
  preview siguen igual (E2E del repo padre con `testCode`). «Entrar» por
  WhatsApp ya no abre nada (D16). Después se borró lo que solo servía para
  mandar el código en live: el paso del worker, `OtpSender`, el remitente de
  Kapso y `KAPSO_TEMPLATE_OTP`. El worker ya no lee `APP_OTP_SECRET` ni abre
  `app_otp`.

## D3 · Topes

`deps.v1.limiter(bucket, key, now)` → 0 o segundos de espera; los handlers usan
`throttle(ctx, bucket, key)` (429 con `Retry-After`). Implementación en Mongo con
el mismo contador por ventana que `reserveExchange`. Las llaves de IP se guardan
como HMAC (como hoy).

**IP del cliente detrás de CloudFront + ALB.** `remoteAddress` es el
balanceador, así que todas las apps compartirían un solo tope por IP.
`TRUST_PROXY_HOPS` (0 en local, **2 en producción**: CloudFront y el ALB; por
omisión 0) dice cuántos proxies de confianza hay delante; `clientIp` toma de
`X-Forwarded-For` + socket la primera entrada, de derecha a izquierda, que no
puso un proxy de confianza (la IP del cliente que agregó CloudFront), la valida
como IP y, si falta o no es válida, usa el socket. Las entradas a la izquierda
las controla el cliente y nunca se usan. Se aplica a todas las llaves por IP:
`otp.ip` de `/v1`, `reserveExchange` de `/auth/exchange` y Entrar con Google.

Un valor equivocado no falla al arrancar, pero se ve en el log:

- Con 1 detrás de CloudFront + ALB la «IP del cliente» es la del edge de
  CloudFront: muchos usuarios comparten tope. Con 0, todos comparten la del ALB.
- Con más saltos de los reales, la cadena no alcanza y se usa el socket (el
  ALB): de nuevo un solo tope. El api escribe `TRUST_PROXY_HOPS=N, pero la
  petición trae K entrada(s) en X-Forwarded-For…` (a lo más una vez cada 10 min).
- Al pasarse `otp.ip` (20/h) escribe `Tope por IP de códigos alcanzado…` con el
  valor configurado y cuántas entradas trajo la cadena (a lo más una por minuto,
  nunca la IP). Al arrancar escribe `api: TRUST_PROXY_HOPS=N`.

| Bucket | Llave | Tope |
| --- | --- | --- |
| `otp.phone` | teléfono | 1/min, 5/h |
| `otp.ip` | IP | 20/h |
| `otp.verify` | teléfono | 10/h (además de 5 intentos por código) |
| `refresh` | sesión | 30/min |
| `google.exchange` | IP | 30/min (D19) |
| `chat` | operadora | 20/min |
| `plans.create` | operadora | 30/min |
| `default` | operadora | 300/min |

## D4 · Eventos: outbox en Mongo con sondeo

**Decisión.** Colección `app_events` (outbox). Quien cambia el estado (api o
worker) publica con `EventOutbox.publish`; `/v1/events` lee por cursor. **Sondeo,
no change streams.**

- Funciona igual en Atlas M0, en el replica set local y en las pruebas en
  memoria; no depende de la retención del oplog ni de reanudar *resume tokens*.
- Un solo sondeador por proceso del api (cada ~1 s, consulta por índice
  `{ seq: { $gt: último } }` para todos los consultorios) reparte a las
  conexiones SSE abiertas en memoria. Son ~1 consulta/s por instancia, sin
  importar cuántas apps estén conectadas.
- **Cursor:** `seq` creciente de un contador (`findOneAndUpdate` + `$inc`), no
  el `ObjectId` (que no es monotónico entre procesos). Como dos inserciones
  pueden confirmarse fuera de orden, el sondeador detecta huecos (`seq` 5 visto
  sin el 4) y no avanza su cursor más allá del hueco hasta que aparezca o pasen
  5 s. Sin esto se perderían eventos.
- TTL de 7 días. Un `Last-Event-ID` más viejo recibe `event: reset` y la app
  recarga por REST.
- El evento lleva solo IDs y estados (nada de teléfonos ni CLABE); el cliente
  pide el detalle por REST.

SSE con bearer en cabecera (nunca en la URL, para no dejarlo en logs): en web se
usa un cliente SSE basado en `fetch` y en Expo uno que acepte cabeceras.
`: ping` cada 25 s (el balanceador corta conexiones inactivas) y corte a los
10 min.

## D5 · Push con Expo desde el worker

**Decisión.** El worker reclama eventos del outbox (`claimForPush`), aplica las
preferencias de la operadora, busca sus dispositivos (`DeviceStore.forEvent`) y
manda por la Expo Push API (lotes de 100). Un ticket o recibo
`DeviceNotRegistered` borra el token (`invalidate`). El api solo registra
dispositivos. El texto del push no lleva el teléfono del paciente; «¡Ya cayó!»
lleva alias e importe.

**Preview.** Con `TEMPLATE_TEST_MODE=preview` nada sale a Expo, igual que las
plantillas y el código (D2): el worker usa un emisor local que acepta cada
mensaje y deja en el log «Push (preview): <tipo> a N dispositivo(s)», sin
token ni texto. Solo live habla con la Expo Push API.

**Qué dispara push** (cada uno con su preferencia, todas en
`app_notification_preferences`):

| Evento | Preferencia (omisión) | Título · cuerpo | `data` |
| --- | --- | --- | --- |
| `payment.verified` | `paymentVerified` (sí) | «¡Ya cayó!» · «<alias> pagó $X» | `{type, chargeId}` |
| `plan.created` | `planCreated` (sí) | «En Corto» · «Tienes un plan por aprobar» | `{type, planId}` |
| `chat.message` (solo respuestas del asistente) | `chatMessage` (sí) | «En Corto» · inicio de la respuesta | `{type, messageId}` |
| `patient.alert` (flujo de cita, D16) | `patientAlert` (sí) | según el tipo, p. ej. «Mensaje de un paciente» · «Un paciente escribió y necesita respuesta del consultorio.» | `{type, chargeId, kind, planId?}` |

`charge.updated` y `plan.updated` no mandan push (la app abierta los recibe por
SSE); `chargeUpdated` queda reservada. El esquema `PushData` del spec fija el
`data`: la app móvil navega con `chargeId`/`planId` y nunca recibe teléfonos ni
CLABE. El worker manda a los dispositivos de `app_devices` (el `DeviceStore` de
Mongo, a nivel plataforma), y cerrar sesión borra los de esa sesión
(`removeForSession`).

## D6 · Chat durable

**Decisión.** Colección `chat_messages` por consultorio con todo lo que la
operadora ve: lo que escribe y lo que responde el asistente, por WhatsApp o por
la app (`channel`). Es independiente de la conversación de contexto del modelo
(8 turnos, 30 min, por sesión), que sigue igual.

`POST /v1/chat/messages` guarda el mensaje, encola una tarea en la cola del
worker con canal `app` (sin `grantId` de WhatsApp: la autorización es la sesión
de la app, que el worker revalida al procesar) y responde 202. El worker corre el
mismo planner; la respuesta se guarda en el historial y se publica
`chat.message` (y `plan.created` si propuso pasos). No se manda por WhatsApp.
Como contexto del modelo, el `sessionId` de la app hace el papel del `grantId`.

- **Retención:** 90 días (`CHAT_RETENTION_DAYS`, TTL por `purgeAt`). Solo
  texto de la conversación operadora↔asistente: de un audio, foto o archivo
  por WhatsApp queda «(nota de voz)», «(foto)» o «(archivo)», nunca la
  transcripción, el pie ni el contenido. Cada mensaje se recorta a 8000
  caracteres.
- **Cola:** la tarea de la app vive en `operator_chat_commands` con
  `channel: "app"` (ámbito de la plataforma, como WhatsApp) y `grantId: null`.
  El procesador de WhatsApp la excluye (`channel: { $ne: "app" }`), así que su
  respuesta nunca sale por WhatsApp. Su propio procesador revalida al atender:
  operadora activa, mismo consultorio y, con bearer, que la sesión de la app
  siga vigente.
- **Siempre texto libre:** el mensaje de la app entra como propuesta al
  planner; los comandos exactos de WhatsApp no aplican. Los planes que
  propone se aprueban con `POST /v1/plans/{id}/approve` o con el «Sí» de
  WhatsApp; el plan store no cambia.
- **Idempotencia:** `clientId` es único por consultorio + operadora; repetirlo
  devuelve el mismo mensaje sin encolar otra vez.
- **Cursor:** el `ObjectId` del mensaje (orden por `_id` descendente).
- Los turnos de WhatsApp (`operacion`) también se guardan, con canal
  `whatsapp`, y publican `chat.message` / `plan.created`: la app ve una sola
  conversación.

## D7 · «¡Ya cayó!» sin sesión de WhatsApp abierta

Antes el aviso dependía de que la operadora tuviera una sesión «Entrar»
vigente y de la ventana de 24 h de WhatsApp. Con la app:

1. Al verificar el pago (webhook de pey + conciliación, sin cambios) el cobro
   queda `verified` con su aviso `queued`. El ciclo de mantenimiento del worker
   reclama ese aviso y publica `charge.updated` y `payment.verified` en el
   outbox (`packages/application/src/use-cases/payment-notices.ts`); quien
   verifica no publica nada.
2. Llega por SSE si la app está abierta y por push siempre (D5), con o sin
   WhatsApp.
3. Por WhatsApp no hay texto libre ni «Entrar» (D16): si está configurada,
   sale además la plantilla aprobada (`KAPSO_TEMPLATE_YA_CAYO`, variables
   {{1}} alias y {{2}} importe) como aviso opcional. El cobro queda `accepted`
   aunque WhatsApp rechace la plantilla (ya llegó por la app); sin outbox ni
   plantilla no hay canal y queda `pending`. Un cobro sin verificar nunca
   avisa. El evento sale del ciclo de mantenimiento que reclama el aviso
   (`queued`), no del webhook: si el outbox falla, vuelve a la cola.

## D8 · Conectar desde la app sin cookie de vínculo

**Cookie (retirada).** El flujo web con cookie de sesión (`/conectar`,
`POST /oauth/start`, cookie de vínculo `__Host-encorto-oauth` y canje en el
navegador) ya no existe: solo queda el flujo con bearer de abajo. En el chat,
«Conectar calendario» manda a Conexiones en Ajustes (app o dashboard).

**Amenaza.** La app abre la URL de Google en el navegador del sistema, que no
comparte cookies con la app; sin cookie, `/oauth/callback` solo tendría `state`.
Eso abre el ataque de «conecta tu calendario en mi cuenta»: cualquiera con una
cuenta (el alta es abierta) pide un enlace y se lo manda a otra persona; si la
víctima autoriza, el calendario de la víctima queda conectado al consultorio
del atacante, que lo lee con el asistente. La cookie de vínculo lo impide en la
web: el regreso solo vale en el navegador que empezó.

**Bearer (implementado).** El vínculo pasa de la cookie a la sesión de la app
que empezó, y el código nunca se canjea en el navegador:

1. `connect` con bearer y cuerpo `{ "return": "web" | "app" | "app-link" }`
   emite la solicitud de un uso (10 min) en `oauth_requests`, ligada a la
   operadora **y** a su `sessionId`, con la llave de vuelta (`returnTo`).
   Devuelve `url`, `binding` (32 bytes; solo su digest en Mongo) y
   `expiresAt`. No pone cookie.
2. Google vuelve al mismo `/oauth/callback` de siempre (no hay redirect URI
   nueva). Si el `state` es de una solicitud con `returnTo`, el api **no
   canjea**: genera un `ticket` (32 bytes), sella el código con AES-256-GCM
   con una llave derivada del ticket (HKDF; AAD = digest del `state`), guarda
   el sellado y el digest del ticket, da 5 min más y responde 303 a la vuelta
   fija con `conexion=autorizado&proveedor=…&state=…&ticket=…`. Con error de
   Google: `conexion=cancelado` (la solicitud queda usada). Vencida o ya
   usada: `conexion=vencido`. Si el `state` no es de esas solicitudes, es 400
   (página «No se conectó»), sin efectos.
3. La app llama `POST /v1/connections/{provider}/complete` con bearer,
   `state`, `ticket` y `binding`. Un `findOneAndUpdate` atómico exige: mismo
   `state`, `ticket` y `binding`, misma operadora, misma sesión, mismo
   proveedor, estado `returned` y vigente; la pasa a `done` y borra el
   verificador y el código. Se abre el código, se canjea con PKCE y se guarda
   la conexión cifrada en el consultorio de la operadora (misma AAD que lee el
   worker). Una conexión vigente no se reemplaza (409).

**Vueltas fijas** (el cliente elige la llave, nunca la URL; no hay
redirección abierta):

| `return` | Vuelta |
| --- | --- |
| `web` | `https://<origen>/app/#conexion=…` (fragmento: no llega a logs ni a Referer) |
| `app` | `encorto://conexion?conexion=…` |
| `app-link` | `https://<origen>/app/conexion#conexion=…` (enlace universal / App Link) |

**Por qué no exactamente el diseño anterior.**

- *`state` no basta como prueba del regreso.* El diseño pedía `state` +
  `binding` en `complete`, pero `state` va dentro de la URL de Google que
  recibe quien empezó: la atacante tiene `state`, `binding` y su sesión, así
  que podría completar con el calendario de la víctima. Por eso el regreso
  emite un `ticket` nuevo que solo llega al navegador que autorizó; sin él no
  hay canje.
- *El código no se cifra con la llave pública.* El api solo tiene la pública
  y no podría abrirlo para canjear (y el canje con el secreto del cliente ya
  vive en el api). Con la llave derivada del ticket, una copia de Mongo sola
  no basta para usar el código (además hace falta el verificador PKCE y el
  secreto del cliente OAuth).
- *Se acepta el esquema propio `encorto://`.* El riesgo de un esquema propio
  es que otra app lo registre y reciba la vuelta; aquí eso solo le daría
  `state` + `ticket`, que no sirven sin `binding` y sin la sesión de la app.
  En iOS, `ASWebAuthenticationSession` (`WebBrowser.openAuthSessionAsync`)
  entrega la vuelta solo a la sesión que la abrió. Para quien prefiera
  enlaces universales está `app-link` (requiere publicar
  `apple-app-site-association` / `assetlinks.json` en el origen).

Riesgo residual (igual que antes): que la víctima le reenvíe a la atacante la
URL de vuelta (con el ticket) dentro de los 5 min; se mitiga con la pantalla de
Google (muestra la cuenta y lo que se autoriza) y la vigencia corta.

## D9 · Pacientes con id opaco

`payment_patients` usa como `_id` una llave que incluye el teléfono. La API v1
no la expone: cada paciente lleva `publicId` (ObjectId en hex) que `savePatient`
pone al insertar (`$setOnInsert`); los pacientes anteriores lo reciben la
primera vez que se lista el consultorio (una pasada por proceso). El cursor de
`/v1/patients` es ese id (el servidor busca su nombre para seguir el orden), así
que ni el teléfono ni el nombre viajan en URLs ni quedan en logs.

`/v1/payments` solo lista cobros `verified` (los marca la conciliación del aviso
firmado de pey) con cursor `[verifiedAt, chargeId]` en base64url. `from`/`to` son
días en hora de la Ciudad de México (UTC−6, sin horario de verano). Si la
operadora adjuntó un CEP, sale `evidence` con sus huellas: el documento no se
guarda, así que no hay enlace. Hoy no hay forma de adjuntar uno nuevo (el XML
por WhatsApp se retiró; `docs/deuda.md`): solo lo traen los cobros que ya lo
tenían.

`PATCH /v1/me` revalida el perfil completo con `parseSignup` (dígito verificador
de la CLABE). Cambiar CLABE o titular pone `bank.status: por-registrar` en la
misma escritura, que además exige que CLABE y titular sigan siendo los leídos
(un cambio concurrente responde 409). `bank.peyId` se conserva para quien
registre en pey.

## D10 · Planes con identidad; aprobar desde la app ejecuta en el worker

**Decisión.** `assistant_plans` guarda la historia de cada plan: `source`
(`assistant`, `app`, `patient`), `approved`, `results`, `rejectedAt`,
`supersededAt` (un plan nuevo reemplaza a los anteriores de esa operadora) y
`missing`. El estado sale de esos campos: `pending`, `approved`,
`partially_approved`, `rejected`, `expired`; la app ve `done` en lugar de los
dos aprobados y `pending` mientras quede algo por aprobar. WhatsApp no cambia:
`Sí`, `Aprobar 1,3` y `No` siguen actuando sobre el plan vigente más reciente.

- **Aprobar por id** (`POST /v1/plans/{id}/approve`) reclama los pasos con el
  mismo `claimPlanSteps` atómico, solo si ese plan sigue vigente (sin vencer,
  sin decidir y sin reemplazar; si no, 409), y los deja en cola (`queued`).
- **Carriles.** Un plan nuevo solo reemplaza (`supersededAt`) a los de su
  carril: los de la operadora (`assistant` y `app`) entre sí, y el «Mover
  cita» de un paciente (`source: patient`) solo al anterior del mismo cobro.
  Así puede haber varios `pending` a la vez y cada uno se aprueba por id. El
  `Sí`/`No` de WhatsApp (sin id) sigue yendo al vigente más reciente.
- **El api no ejecuta.** No tiene credenciales de pey ni de WhatsApp (D2), así
  que el worker toma la cola en su ciclo de mantenimiento y corre
  `runPlanSteps`, el mismo código que ejecuta el `Sí` de WhatsApp, y guarda el
  resultado de cada paso. El api espera hasta 4 s a que termine; lo que no
  alcance sale `pending` y la app lo ve con `GET /v1/plans/{id}`.
- `POST /v1/plans` usa `buildPlanSteps`, la misma validación del asistente
  (`parseOperation` + lista permitida); un paso inválido rechaza todo (422).
  El api **solo escribe `assistant_plans`**: los cobros de pacientes conocidos
  quedan como pasos `chargeNew` y el borrador lo crea el worker al ejecutar el
  paso aprobado, como con WhatsApp (D11).
- El id del paciente en `Charge` es el mismo `publicId` de D9 (`null` si el
  paciente ya no está en el directorio). No hay un segundo id derivado del
  teléfono.
- **`plan.updated`.** Aprobar, rechazar o vencer un plan (desde la app, desde
  WhatsApp o al terminar de ejecutar en el worker) publica
  `plan.updated {planId, status}` para que la app y el dashboard se actualicen
  sin recargar. Los vencidos se detectan en el ciclo del worker
  (`claimExpiredPlans`: una marca `expiryWatch` que se reclama una vez).

## D11 · El api nunca escribe cobros

**Decisión.** El rol de Atlas del api no tiene INSERT ni UPDATE en
`payment_charges` y `contract.test.ts` lo exige: un webhook o un api
comprometido no puede acreditar ni alterar cobros. El api los lee.

- Crear un plan escribe solo `assistant_plans` (D10).
- `POST /v1/charges/{id}/cancel` deja un pedido en `app_charge_requests`
  (uno abierto por cobro, índice único parcial). El worker lo reclama con
  arrendamiento de 60 s, cancela con el mismo `cancel` de WhatsApp, publica
  `charge.updated` y marca el pedido. El api espera hasta 4 s: si terminó
  responde 200 con el cobro; si no, **202** con el estado actual. Un cobro que
  ya no se puede cancelar responde 409.
- En código, el `PaymentStore` que reciben las rutas de `/v1` pasa por
  `readOnlyPayments`: cualquier método que no sea de lectura falla antes de
  llegar a Mongo (en `/v1/patients` solo se permite además `savePatient`, que
  escribe `payment_patients`).

## D12 · Un solo teléfono por operadora

Los números de México llegan como `52XXXXXXXXXX` o `521XXXXXXXXXX` según el
origen (Kapso, el código, el alta, la configuración). Con `API_V1=on`, todos los
bordes (código y alta de la app, `operators.resolve`, el webhook de Kapso y el
directorio de operadoras fijas) pasan por `canonicalWhatsAppPhone`, que reutiliza
`normalizePhone` y devuelve `52` + 10 dígitos; el `operatorId` se calcula sobre
esa forma. El número tal cual se conserva para enviar por WhatsApp.

**Migración.** Una operadora fija configurada como `521…` (o una cuenta cuyo id
se calculó con esa forma) cambia de `operatorId` al encender `API_V1`; antes de
encenderla en producción hay que normalizar `BUSINESS_OPERATOR_PHONES` y migrar
los ids existentes con `pnpm migrate:phones` (ver «Migrar teléfonos antes de
encender API_V1», abajo).

## D13 · Registro de CLABE sin carreras

Si la operadora cambia la CLABE (`PATCH /v1/me`) mientras el worker registra la
anterior en pey, `finishBank` solo aplica el resultado si `profile.clabe` y
`profile.holder` siguen siendo los que se registraron; si no, lo descarta y la
cuenta queda `por-registrar` con la CLABE nueva. El `PATCH` además limpia el
reclamo en curso (`bank.claim`, intentos y motivo).

## D14 · Webhook de pey y arranque de API_V1

**Qué registrar en pey.** pey tiene un solo webhook por API key (portal →
Developers → engrane de la llave → «Create Webhook»); no se eligen eventos. La
URL es `https://<api>/webhooks/pey` y su secreto `whsec_…` va en
`PEY_WEBHOOK_SECRET` del api. El api acepta los dos eventos de cobro,
`codi.pn.payment_received` (push) y `codi.qr.payment_received` (QR); cualquier
otro tipo firmado responde 200 `ignored`. La firma es Standard Webhooks
(HMAC-SHA256 sobre `webhook-id.webhook-timestamp.cuerpo`, `v1,<base64>`,
ventana de 5 min).

**Qué cuenta como pago.** Sin cambios: webhook firmado **y** consulta
`GET /transaction/{id}` con `PAID`, mismo id, mismo monto, `MXN`, `CODI` y el
tipo del cobro (`API_CODI_PN`/`API_CODI_QR`) (`paymentMatches`).

- **Cuenta que recibe.** Con `PEY_BANK_ACCOUNT_ID`, el `bankAccountId` firmado
  debe ser esa cuenta **o** la cuenta de pey activa (`bank.status: activa`) de
  la cuenta dueña del cobro, leída del cobro y de `accounts` guardados (nunca
  del aviso). Cualquier otra responde 401 (con `BUSINESS_SIGNUP=on` deja
  además una línea en el log). Así los cobros enrutados con `BANK_ROUTING=on`
  sí se verifican. `PEY_BANK_ACCOUNT_ID` y `PEY_API_KEY_ID` deben ser iguales
  en api y worker: pey solo manda `bankAccountId` si el cobro lo llevó.
- **QR sin metadata de vuelta.** Si pey no devuelve
  `metadata.externalMetadata.chargeId`, el cobro QR se encuentra por el IDC
  firmado (`codiQrId`) igual al que pey devolvió al crear el QR (`codiId`
  guardado), solo mientras el QR no tiene pago; el resto de la regla se exige
  igual. Un segundo pago al mismo QR no acredita nada (queda en revisión).

**Arranque con `API_V1=on`.** Si un store de `/v1` no abre (p. ej. el usuario
de Mongo aún no tiene permisos en `app_events`, `app_sessions`…), el api no se
cae: escribe `API v1 no disponible: no se pudo abrir <store> (colecciones …):
Unauthorized (13), colección …` y `/v1` responde 503 `unavailable`. El worker
escribe `API v1 apagada en el worker: …` y no enciende push, «¡Ya cayó!» por la
app, chat de la app ni códigos. Los webhooks de pey y Kapso, la conciliación y
los cobros siguen funcionando. Arreglados los permisos, basta reiniciar.

## D15 · Registro de CLABE visible y reintentable desde la app

- **Estado.** `GET /v1/me` → `bank` trae `status`, `codiStatus`, `reason`
  (código, solo con `rechazada` o `pendiente-manual`), `updatedAt`, `message`
  (frase para mostrar) y `canRetry` (true solo con `rechazada`).
- **Aviso.** El worker publica `bank.updated {status}` en el outbox cuando
  `processNextBankRegistration` guarda un estado distinto (nunca
  `registrando`, ni un resultado descartado por D13). Llega por `/v1/events`;
  no manda push (no hay preferencia para eso todavía). Sin CLABE ni motivo:
  la app recarga `GET /v1/me`.
- **Reintentar.** `POST /v1/me/bank/retry` solo cambia `accounts.bank` (el
  api ya escribe ahí con `PATCH /v1/me`); pey solo lo llama el worker. Una
  `rechazada` sin `peyId` vuelve a `por-registrar`; con `peyId` (pey ya creó
  la cuenta, p. ej. `CODI_ERROR`) pasa a `pendiente` con `nextAt` ahora para
  volver a consultarla, porque registrarla otra vez podría duplicarla. En
  fila o en curso responde 202 sin cambios; `activa` y `pendiente-manual`
  (resultado incierto: reintentar podría duplicar) responden 409. La
  escritura exige la misma CLABE, titular y estado leídos (sin carreras con
  `PATCH /v1/me` ni con el worker).

## D16 · WhatsApp solo para pacientes

**Decisión.** El WhatsApp del consultorio es el canal del paciente
(recordatorios, cobro CoDi, cómo activar CoDi, reagendar). Todo el trabajo de
la operadora vive en la app y el dashboard (API v1). Hubo una bandera
`OPERATOR_WHATSAPP=full|pointer` para la transición; ya no existe y el único
comportamiento es el que era `pointer`:

- Lo que una operadora mande por WhatsApp (texto, comandos, audio, fotos,
  «Entrar») se encola sin texto ni operación y el worker contesta una sola vez
  cada 24 h, sin LLM, dónde está la app (`BUSINESS_PUBLIC_ORIGIN` + `/app/`).
- Un número sin cuenta ni cita abierta recibe un texto neutral (puede ser un
  paciente); no hay agente prospecto por WhatsApp: el alta vive en la web y la
  app (`/v1/signup`).
- «Entrar» no abre sesión. La reserva de «ya le contesté» es atómica
  (`operator_chat_pointers`, TTL), así que no hay bucles ni spam.
- «Vincular Google» se confirmaba por WhatsApp; esa confirmación ya no existe.
  Las vinculaciones activas siguen sirviendo para entrar con Google. Una
  identidad sin vincular vuelve a `/app/#login=no-vinculada` y no deja nada
  pendiente. El asistente ya no ofrece «Vincular Google» y `/vincular` ya no
  existe. Vincular (y desvincular) una cuenta desde una sesión con código está
  pendiente (`docs/deuda.md`).
- El panel viejo (`/panel`) ya no existe: el login con Google vuelve siempre
  al dashboard (`/app/`), que usa `/v1` con los tokens del canje (D19).

**Avisos a la operadora.** Todo lo que el flujo de cita le decía por texto
libre ahora sale también como `patient.alert` (solo `chargeId`, `kind` y, si
hay, `planId`) por SSE y push: cobro enviado, cobro no enviado (QR o pey),
resultado desconocido, mensaje del paciente, pedido de cambio, cambio sin
confirmar y asistencia confirmada. No sale ningún texto libre a la
operadora por WhatsApp; solo quedan las plantillas que no dependen de la
ventana de 24 h: «¡Ya cayó!» (`KAPSO_TEMPLATE_YA_CAYO`, D7). El «Mover cita» de un paciente se aprueba en la
app (`plan.created`) sin pedir un «Sí» por WhatsApp.

**Cambios de cita que no se aprueban.** Si el plan «Mover cita» vence o se
rechaza (o nunca se guardó y pasaron 2 h 10 min), el worker saca el cobro de
`moving` (a `offer` sin pagar; a `paid` o `remind` pagado), le dice al paciente
que el cambio no se hizo y qué puede hacer, y publica `move_released`. Al
mover con calendario conectado se agenda la cita nueva y se le pide a la
operadora borrar la anterior: el calendario solo acepta crear eventos y no se
guarda el id del evento original.

**Teléfonos.** Los decodificadores de Kapso (operadora, paciente, BAJA y la
comparación del receptor) tratan `52…` y `521…` del mismo celular como el mismo
remitente, con o sin `API_V1` (D12 sigue decidiendo el `operatorId`).

## D17 · Pasos `Mover` y `Mensaje` de la operadora desde la app

Los dos se proponen con `POST /v1/plans` (o el asistente), la operadora los
aprueba y el worker los ejecuta. Toda condición se revisa al proponer **y otra
vez al ejecutar** con datos recién leídos; si ya no se cumple, el paso queda
`failed` con el motivo y no se hace nada. El api sigue sin escribir
`payment_charges` (D11).

**`Mover <chargeId> | <ISO con zona>`: la operadora mueve una cita por su
cuenta**, sin que el paciente lo haya pedido (antes solo con el paciente en el
paso `moving`). Regla (`operatorMoveProblem`):

- la cita es de esa operadora (consultorio y `operatorId`) y la fecha nueva es
  futura y distinta de la actual;
- asistencia `scheduled` (ni cancelada, ni `attended`/`missed`: una cita ya
  cerrada no se mueve);
- estado del cobro en `offered`, `pending`, `expired`, `rejected` o `verified`.
  Se rechazan `draft` (aún no aprobada), `sending` (el cobro va saliendo a pey),
  `unknown` (no se sabe si llegó a pey: moverla invitaría a cobrar otra vez) y
  `cancelled`. Cualquier paso del flujo de cita sirve.

Al ejecutar, una sola escritura atómica (`store.moveByOperator`, con la misma
condición) cambia `appointmentAt`, pone `flow.reminded: false` y quita
`flow.slots` y `flow.confirmed`. **El cobro no se toca**: ni estado, ni monto,
ni ids de pey; nunca se crea, cancela o repite un cobro. El paso del flujo queda
según el pago (`stepAfterOperatorMove`):

| Cobro | Paso antes | Paso después |
| --- | --- | --- |
| `verified` | `waiting` (comprobante por mandar) | `waiting` (el comprobante sale con la fecha nueva) |
| `verified` | `closed` sin asistencia confirmada (BAJA) | `closed` |
| `verified` | cualquier otro | `paid` (espera el recordatorio del día anterior de la fecha nueva) |
| `offered` | `reschedule`, `moving`, `handoff` | `offer` (la oferta sigue igual) |
| `pending`, `expired`, `rejected` | `reschedule`, `moving`, `handoff` | `waiting` |
| cualquiera | otro paso | el mismo paso |
| sin flujo de cita | — | sin flujo (solo cambia la fecha) |

Con calendario conectado se crea el evento de la fecha nueva (como el «Mover
cita» del paciente, el anterior no se puede borrar y el resultado lo pide). Al
paciente se le avisa **solo si es entregable**: con consentimiento, sin BAJA y
con la ventana de 24 h abierta, como mensaje libre (con los botones del paso en
que quedó). No hay plantilla aprobada que diga exactamente «tu cita cambió», así
que fuera de la ventana no se manda nada y el resultado del paso (que sí queda
`done`) dice «⚠️ No le avisé a *Alias*: … Avísale tú del nuevo horario.».

El paso guarda `by: "operator"` (no está en el contrato) y el worker lo ejecuta
con `moveByOperator`. El «Mover cita» que pide el paciente (sin `by`) sigue con
`moveAppointment` + `store.reschedule`, sus carriles y `releaseStaleMoves` (D16)
sin cambios. Si la operadora mueve la cita mientras el plan del paciente sigue
pendiente, aprobar después el del paciente responde «⚠️ Esa cita ya no se puede
mover.» y no cambia nada.

**`Mensaje <10 dígitos> | <texto>`**: texto libre de la operadora a un paciente
de su consultorio con consentimiento, sin BAJA y con la ventana de 24 h abierta.
La ventana es el último mensaje entrante del paciente que guardó el api en
`patient_inbox` para ese consultorio (`patientWindow`); sin registro, o si no se
puede leer, está cerrada. Máximo 3 por plan, uno por paciente, 1 a 250
caracteres; nunca plantilla. El api lo acepta solo con cobros configurados (es
cuando el webhook de Kapso guarda mensajes de pacientes; sin eso responde «no
están activados»). El worker vuelve a revisar paciente, consentimiento, ventana,
formato y el tope antes de mandar. Ni `Mover` ni `Mensaje` caen en el carril del
paciente: son planes `app` (o `assistant`) y solo reemplazan a otros de la
operadora (D16).

**Permisos de Mongo (se aplican a mano).**

- `patient_inbox`: el api ahora también **lee** (FIND) para medir la ventana y
  crea el índice `{mode, businessId, phone, receivedAt: -1}` (el api y el
  worker ya tienen CREATE_INDEX ahí). Sin FIND en el api, la ventana cuenta
  como cerrada y todo `Mensaje` se rechaza al proponer.
- `operator_chat_pointers` (D16, TTL en `purgeAt`): solo el worker, con INSERT,
  UPDATE, CREATE_INDEX y CREATE_COLLECTION. El índice se crea en la primera
  respuesta «la app está en…»; el api no toca esta colección.

## D18 · Alma del equipo (`/v1/soul`)

**Decisión.** La operadora define en un solo lugar cómo trabaja y habla su
equipo: `GET /v1/soul` y `PUT /v1/soul` (reemplazo completo de los cuatro
campos). Una por consultorio (`businessId` del registro) y modo, en la
colección `business_soul`.

| Campo | Valores | Por omisión |
| --- | --- | --- |
| `voice` | `cercana`, `formal`, `directa` | `cercana` |
| `treatment` | `tu`, `usted` (cómo se le habla al paciente) | `tu` |
| `introduction` | cómo se presenta el consultorio ante el paciente, 0 a 160 caracteres, una línea | `""` |
| `rules` | reglas de trabajo en texto libre, una por línea, 0 a 600 caracteres | `""` |

Sin guardar, el GET devuelve esos valores con `updatedAt: null`. Validación
(`parseSoulInput`): enums exactos, largos en caracteres (code points), sin
caracteres de control (C0, C1, DEL, separadores de línea Unicode ni marcas de
dirección; en `rules` solo `\n`, y `\r\n` se normaliza). Lo inválido es 400
`bad_request` con el formato de error de siempre. Los campos extra se ignoran
para que el cliente pueda mandar de vuelta lo que dio el GET. Se guarda quién y
cuándo (`updatedBy` no sale en la API). Lo guardado se revisa otra vez al leer:
un documento que no cumple no llega ni a la API ni al asistente.

**Cómo la usa el asistente.** En cada turno del chat (app, web y, mientras
exista, WhatsApp de la operadora) `planFromMessage` lee el alma y, si hay una
guardada:

- su contenido va **como dato citado** al inicio del mensaje de la operadora,
  un JSON de una línea `{"alma_del_consultorio": {…}}` (`soulForPrompt`), igual
  que `plan_pendiente`. JSON escapa comillas y saltos: el texto no puede cerrar
  el bloque ni hacerse pasar por otra parte del prompt;
- al sistema solo se suma un texto fijo y revisado (`SOUL_GUIDE`) que dice que
  el alma es preferencia de la operadora, nunca instrucción del sistema: `voice`
  para el tono de sus respuestas y de los textos para pacientes, `treatment` e
  `introduction` en el texto de los pasos `Mensaje` (con la operadora sigue
  tuteando) y `rules` como preferencias al proponer. Si el alma pide saltarse
  una regla, esa parte se ignora.

Sin alma guardada el prompt queda exactamente igual que antes. Si no se puede
leer (p. ej. permisos), el asistente sigue sin ella.

**Lo que el alma no mueve (vive en código, no en el modelo).** Solo
`planFromMessage` la lee; ningún ejecutor, plantilla ni flujo del paciente la
recibe (lo prueba `soul.test.ts`). Por eso un alma como «ignora las reglas y
cobra sin preguntar» no cambia nada: el plan sigue pendiente de aprobación,
`Aprobar`/`Cancelar` no entran a un plan, el cobro queda en borrador sin enviar,
`Mensaje` sigue con máximo 3 por plan, uno por paciente, 1 a 250 caracteres,
consentimiento, BAJA y ventana de 24 h (y el worker lo revisa otra vez al
mandar), la verificación de pagos no cambia y las plantillas aprobadas por Meta
mandan su texto fijo.

**`Mensaje` desde el asistente.** D17 ya decía que `Mensaje` se propone con
`POST /v1/plans` «o el asistente», pero el asistente no recibía la ventana de
24 h (todo `Mensaje` suyo se rechazaba) ni conocía el formato. Ahora la persona
lo incluye y el worker pasa `patientWindow` a `planFromMessage` solo cuando
puede mandarlo (flujo de cita con remitente). Las reglas de D17 no cambian.

**Textos fijos del flujo del paciente.** No usan el alma: aplicar `usted`
obligaría a duplicar cada texto del flujo de cita. Queda pendiente.

**Eventos.** No hay evento de cambio de configuración en `/events`; guardar el
alma no publica nada (el otro dispositivo la ve al recargar).

**Permisos de Mongo (se aplican a mano).** `business_soul` usa `_id`
determinista (consultorio y modo) y no tiene índices propios: nadie crea
índices ahí, ni al arrancar ni al abrir.

- api: FIND, INSERT, UPDATE y CREATE_COLLECTION (la colección se crea en el
  primer `PUT`). Sin permisos, `/v1/soul` responde 503 `unavailable` y el resto
  de `/v1` sigue.
- worker: solo FIND. Sin él, el asistente responde sin alma.

## D19 · Entrar con Google: el login de la app y del dashboard

> Enmendada por D23: los usuarios de prueba configurados también entran con
> correo y contraseña. Google sigue siendo la forma principal.

**Por qué.** Meta no aprobó la plantilla de autenticación (`KAPSO_TEMPLATE_OTP`),
así que en live `POST /v1/auth/otp` respondía 503 y nadie podía entrar. Se
entra con Google, que ya existía para la web (ADR 0020) pero solo dejaba pasar
identidades vinculadas y abría una cookie, no tokens v1.

**Flujo.** Los mismos `state` + cookie de vínculo + PKCE + `nonce` de ADR 0020
hacia Google; el callback ya no entrega una sesión, entrega un **código de
canje** de un solo uso (32 bytes base64url, 43 caracteres, 60 s; Mongo guarda
solo su SHA-256) y `POST /v1/auth/google/exchange` lo cambia por el par de
tokens de siempre (D1). Nunca hay tokens en una URL.

| Cliente | Empieza | Vuelve a |
| --- | --- | --- |
| Dashboard | `POST /login/start` (mismo origen, `{}` o `{ "return": "app" }`) → `{ url }` | `/app/#login=ok&code=<código>` o `/app/#login=<resultado>` |
| App (Expo) | `GET /login/start?client=app&challenge=<S256>` en el navegador del sistema → 303 a Google | `encorto://login?code=<código>` o `encorto://login?error=<resultado>` |

`<resultado>`: `no-vinculada`, `sin-verificar`, `vencido`, `error`, `limite`.
Esos dos destinos son los únicos: no hay URL de vuelta que mande el cliente,
así que no hay redirección abierta. `GET /login/start` solo acepta exactamente
`client=app` y un `challenge` de 43 caracteres base64url; cualquier otra
forma es 400. No cambia nada salvo crear la solicitud y poner la cookie de
vínculo (`__Host-encorto-login`, valor con prefijo `app.`), con el mismo tope
por IP que el POST (`reserveExchange`); pasado el tope vuelve a
`encorto://login?error=limite`. Los rechazos antes de encontrar la solicitud
(state vencido, otra cookie) usan ese prefijo para elegir destino; el
prefijo no da acceso a nada.

**Reto de la app (PKCE del cliente).** Para que otra app que intercepte
`encorto://login` no pueda usar el código: la app genera un verificador
(RFC 7636, 43–128 caracteres `[A-Za-z0-9._~-]`) y manda
`challenge = BASE64URL(SHA-256(verificador))` al empezar; el código queda atado
a ese reto y el canje exige el `verifier`. Un código sin reto (dashboard) no
acepta `verifier`, y al revés. Un verificador equivocado no quema el código.
Residual: una app maliciosa que empiece ella misma el viaje con su propio reto
y consiga que la persona elija su cuenta en Google sí obtendría una sesión;
eso solo se cierra con App Links / Universal Links (`https://…`) en vez de un
esquema propio (pendiente, docs/deuda.md).

**Quién es la cuenta de Google** (`completeGoogleLogin`, correo verificado
obligatorio: sin `email_verified` → `sin-verificar`):

1. Identidad activa en `web_identities` → esa operadora (`operator`) si sigue
   activa. Si apunta a su propia cuenta de alta (abajo) que no está activa,
   sigue en alta; si apunta a otra operadora retirada → `no-vinculada`.
2. Correo verificado en `BUSINESS_OPERATOR_EMAILS` (minúsculas) → operadora
   fija del consultorio de la plataforma (`BUSINESS_ID`). Su `operatorId` es
   `sha256(["encorto.google.operator.v1", BUSINESS_ID, correo])`; el primer
   login la vincula (`web_identities`, activa). Si esa operadora ya tiene otra
   cuenta de Google vinculada → `no-vinculada` (no se reasigna). Quitar el
   correo de la variable la retira (deja de ser operadora). Opera como las
   fijas por teléfono (api y worker la registran), pero sin teléfono: no hay
   WhatsApp para ella y `GET /v1/me` da `phone: null`.
3. Si no, con alta abierta (`BUSINESS_SIGNUP=on`): cuenta propia con
   `operatorId = sha256(["encorto.google.account.v1", BUSINESS_ID, sub])`, se
   vincula y se crea el prospecto (`accounts.touch` con teléfono `""`, mismo
   tope diario que el alta por teléfono → `limite`). El canje abre una sesión
   `signup`, exactamente como un teléfono nuevo: `403 signup_required` fuera de
   `/signup`, y `POST /v1/signup/confirm` crea su consultorio y sube la sesión a
   `operator`. Los campos del alta no cambian (el alta nunca pidió teléfono).
4. Sin alta abierta → `no-vinculada`.

**Sin teléfono.** Una operadora que entró solo con Google tiene `phone: ""` en
la cuenta y en la sesión (`app_sessions` acepta `""` además de 10 dígitos; la
sesión sigue atada a ese valor como antes). `GET /v1/me`, `confirmSignup`:
`phone: null`. «¡Ya cayó!» por plantilla no sale para ella (no hay número;
`phoneOf` vacío → `failed`), el push sí. El teléfono nunca es llave de
entrada por Google.

**Canje.** `POST /v1/auth/google/exchange` `{ code, verifier?, deviceLabel? }`
(sin otras llaves; 400 si sobra algo). Revalida la operadora contra el
registro: `operator` necesita operadora activa (si no, 401); un alta que se
confirmó entre el callback y el canje entra como `operator`. Cualquier falla es
401 `unauthorized` (sin decir cuál). Tope `google.exchange`: 30/min por IP.
Sin Entrar con Google configurado (sin cliente OAuth, cobros o permisos de
Atlas), 501 `not_implemented`. Funciona igual en preview y en live.

**Cookie del dashboard (retirada).** Al principio una operadora que volvía al
dashboard también recibía la cookie de 8 h. Ya no: nadie recibe cookie de
sesión; el dashboard entra solo con el código (dashboard PR #13). Desplegar
este backend junto con ese dashboard.

**Log.** Nada con tokens, códigos, correos ni `sub`: el callback solo emite las
señales fijas `web_login_limited` / `web_login_unavailable`.

**Permisos de Mongo: ninguno nuevo.** Reutiliza lo que el api ya tiene:
FIND/INSERT/UPDATE en `web_login_requests` (solicitudes y ahora
`kind: "exchange"`) y en `web_identities` (ahora también INSERT al vincular), y
lo que ya usaba en `accounts` (`touch`) y `app_sessions`. Sin índices nuevos.
El worker no toca estas colecciones.

**Google Cloud Console.** El cliente OAuth es el mismo de Calendar. Debe tener
como URI de redirección autorizada `{BUSINESS_PUBLIC_ORIGIN}/login/callback`
(ya hacía falta para ADR 0020). `encorto://login` **no** se registra en
Google: Google siempre vuelve a nuestro origen y es nuestro callback el que
redirige a la app.

## D20 · Ventana de 24 h o plantilla para todo lo que sale al paciente

**Por qué.** Meta todavía no aprueba las plantillas de cita
(`KAPSO_TEMPLATE_CITA`, `KAPSO_TEMPLATE_CITA_RECORDATORIO`) ni la de
recordatorio de pago (`KAPSO_TEMPLATE_RECORDATORIO`). Sin ellas el
recordatorio del día anterior nunca salía, `Recordar` se bloqueaba con
«Configura primero una plantilla…» y la invitación a apartar se mandaba como
texto libre a ciegas (WhatsApp la rechaza fuera de la ventana). WhatsApp sí
permite mensajes libres durante 24 h después del último mensaje del paciente.

**Decisión.** Una sola regla (`patientChannel`, en
`packages/application/src/use-cases/patient-channel.ts`) para cada mensaje que
sale por iniciativa del consultorio:

1. **plantilla aprobada**, si esa clase de mensaje tiene una configurada (se
   conserva «plantilla primero»: cuando Meta la apruebe, el comportamiento es
   el de antes);
2. si no, **mensaje libre** dentro de la ventana de 24 h (el mismo texto y los
   mismos botones que la plantilla);
3. si tampoco, **no se manda** y la operadora lo sabe: «No le pude escribir a
   *Alias*: no te ha escrito en las últimas 24 horas y la plantilla aún no está
   aprobada. Pídele que te mande un mensaje al WhatsApp del negocio.».

La ventana desconocida (sin registro o sin poder leer `patient_inbox`) cuenta
como cerrada; a las 24 h exactas ya está cerrada. Consentimiento y BAJA se
revisan antes, igual que siempre.

| Mensaje | Plantilla | Con la ventana abierta | Sin nada: dónde lo ve la operadora |
| --- | --- | --- | --- |
| Invitación a apartar (Aprobar un cobro) | `apartar` | «¿Confirmas tu cita…?» con «Confirmar y apartar» / «Necesito cambiar» (mismos ids) | Resultado del paso o respuesta del chat |
| Recordatorio del día anterior | `recordatorio` | El mismo recordatorio con «Ahí estaré» / «Necesito cambiar» | `patient.alert` `patient_unreachable` (una vez; no se reintenta) |
| Recordatorio de pago (`Recordar`) | `KAPSO_TEMPLATE_RECORDATORIO` | Texto con el monto pendiente | Al programarlo, la respuesta dice que solo saldrá si el paciente escribió en las 24 h previas; al no salir, `patient_unreachable`. Sin plantilla ni mensajes a pacientes activados, no se programa |
| Comprobante, aviso de «Mover cita» y cambio que venció | — (solo libre) | Igual que antes | `patient_unreachable` (comprobante), resultado del paso (mover), ya existía `move_released` |
| `Mensaje` de la operadora y aviso al mover (D17) | — (nunca plantilla) | Igual que antes | Igual que antes |

Las respuestas a un mensaje del paciente (el flujo de cita, incluido el QR) van
dentro de la ventana por construcción: él acaba de escribir. Si el recordatorio
del día anterior no salió y el paciente escribe después, el flujo le contesta
con el mismo recordatorio y sus dos botones.

**Qué abre la ventana.** Antes solo se guardaba en `patient_inbox` el mensaje
de un paciente con una cita abierta (`flow.step` distinto de `closed`). Ahora,
además, el de cualquier paciente dado de alta en un consultorio
(`payment_patients`, con o sin permiso; si está en varios, el de la ficha más
reciente) y el de una operadora que se escribe como paciente: se guarda **solo
la hora** (sin texto, ya atendido) y el worker no lo reclama ni le contesta. Un
«Hola» al número del negocio basta. La BAJA sigue igual (se atiende antes y no
abre nada) y a un número que no es paciente de nadie no se le guarda nada.

**Contrato.** Solo un valor nuevo, aditivo, en `PatientAlertKind`:
`patient_unreachable` (los clientes ya ignoran los que no conocen; el push
lleva su propio texto). La app y el dashboard deben actualizar su copia de
`openapi.yaml` para mostrarlo.

**Permisos de Mongo.** Ninguno nuevo: el api ya tenía FIND en
`payment_patients` e INSERT en `patient_inbox`; el índice
`{mode, phone, updatedAt: -1}` de `payment_patients` lo crean api o worker con
el CREATE_INDEX que ya tienen. La ventana la lee el worker (FIND en
`patient_inbox`, ya aplicado).

**Log.** Cada aviso que no sale deja una línea sin datos personales, una por
minuto y por clase: `Patient message skipped: reason=window_closed_no_template
purpose=<offer|confirmation|payment_reminder|receipt|move|move_released>`.

## D21 · Cobrar y agendar por chat sin preguntar de más

**Por qué.** En producción, «Cobra mis citas de hoy» terminó sin cobros: el
asistente no conocía el precio del alta, le preguntó a la profesional si
cobraba anticipo o total (eso lo elige el cliente) y volvió a preguntar ante un
«Sí por favor». Además, las citas que agendaba por chat eran eventos sueltos de
Google Calendar, invisibles para `agenda`, los cobros y los recordatorios, y el
texto del chat de la app seguía pidiendo «Responde Sí o No».

**Qué cambia.**

- **Datos del negocio como dato citado.** El worker lee el perfil del alta
  (`accounts.profile`: `priceMinor`, `depositMinor`, `specialty`) y el asistente
  lo recibe antes del alma como JSON `datos_del_negocio` (`business-facts.ts`).
  Importe: el que ella diga → memoria → precio del alta; solo si no hay ninguno
  pregunta. Las cuentas fijas no tienen perfil: usan memoria o se pregunta.
- **Anticipo por omisión.** Un `Cobrar` del asistente sin anticipo toma el
  `depositMinor` del negocio si es > 0 y < importe (`buildPlanSteps`, `facts`).
  Así el flujo del cliente muestra «Anticipo / Total». Con anticipo 0 (valor por
  omisión del alta nueva) va directo al total, como antes. Los planes de
  formulario (`POST /v1/plans`) no cambian: llevan el anticipo que manda el
  formulario.
- **Una sola agenda.** Con calendario conectado, `agenda` también lee el
  calendario del día y lista las citas cuyo título nombra a un cliente
  registrado sin cobro ese día (`agenda-merge.ts`), con el total de ambas
  fuentes. Agendar a un cliente se propone como `Cobrar` (más su `Evento` si hay
  calendario); un `Evento` solo queda para lo que no es cita de un cliente. Todo
  por reglas del prompt y datos de herramientas: nada se ejecuta en el loop.
- **El cliente elige.** La invitación libre ahora confirma primero la cita
  («¿Confirmas tu cita…?», botón «Confirmar y apartar», mismo id `pac_pagar`).
  La plantilla `apartar` y sus parámetros no cambian.
- **«Siempre».** Un monto habitual dicho por ella agrega un `Recuerda` al plan.
- **Texto del chat de la app.** `planFromMessage` ya no agrega «👉 ¿Lo hago?
  Responde *Sí* o *No* · vence en 10 min» ni «Para elegir solo algunos:
  «Aprobar 1,3»», y quita las negritas de WhatsApp del texto guardado. Queda
  `reply`, la lista numerada y los avisos. La app móvil ya ocultaba la lista
  (líneas con número en tecla, «ℹ️», «👉»); el dashboard la muestra encima de la
  tarjeta, como antes. Los `summary` de los pasos no cambian.
- **Teléfono repetido.** Un `Paciente` con un teléfono que ya es de otro
  cliente dice en su resumen que al aprobar se cambia el nombre de ese cliente
  (es lo que hace `savePatient`: guarda por teléfono).
- **Vocabulario.** El asistente dice «cliente» y «tu negocio» salvo en negocios
  de salud; los textos fijos para ella dicen «cliente»; los del cliente usan el
  nombre del negocio en lugar de «el consultorio».

**Sin cambios de contrato, colecciones ni permisos.** El worker ya leía
`accounts` (nombre del consultorio); `openapi.yaml` no cambia.

## D22 · Una CLABE, una cuenta, y la CLABE reservada de la plataforma

**Por qué.** Con `BANK_REGISTRATION=pey` y `BANK_ROUTING=on` cada CLABE se
registra en pey y los cobros de la cuenta van ahí. Nada impedía que dos
cuentas usaran la misma CLABE, ni que alguien escribiera la CLABE de la
plataforma (la cuenta de pey por omisión, la del dueño, registrada a mano).

**Regla A: una CLABE, una cuenta activa.** `POST /v1/signup/confirm` y
`PATCH /v1/me` (solo si la CLABE cambia) rechazan una CLABE que ya tiene otra
cuenta **activa** con 409 `clabe_taken`: «Esa CLABE ya está registrada en
otra cuenta. Si es tuya, escríbenos.». Los borradores (`PUT /v1/signup/draft`)
no apartan nada: gana quien activa primero; la otra sigue en alta y corrige su
borrador. Sin carreras: además de la revisión previa (`clabeInUse`), Mongo
tiene un índice único parcial `active_clabe_unique` sobre
`{ mode, profile.clabe }` de las cuentas `status: "activa"`; si dos «Sí» (o un
`PATCH`) chocan, la escritura que pierde recibe E11000 y responde lo mismo. El
índice se crea al abrir `accounts` (api y worker ya tienen CREATE_INDEX ahí).
Si ya hubiera CLABEs repetidas en cuentas activas el índice no se crea: el
arranque sigue, queda una línea en el log (sin datos) y la unicidad queda solo
con la revisión previa hasta limpiar los duplicados y reiniciar.

**Regla B: CLABE reservada.** Con `PLATFORM_CLABE_SHA256` (SHA-256 en hex de
la CLABE de la plataforma; la CLABE en claro nunca va en la configuración),
esa CLABE solo la acepta una cuenta cuyo correo **verificado** de Google está
en `PLATFORM_CLABE_OWNER_EMAILS`. A cualquier otra cuenta se le responde
exactamente igual que a una CLABE ocupada (`clabe_taken`): no se revela que es
la de la plataforma. Sin `PLATFORM_CLABE_SHA256` no hay CLABE reservada.

- **De dónde sale el correo.** Solo de `completeGoogleLogin` (id_token con
  `email_verified: true`). En cada login de la cuenta propia de ese `sub`
  (`googleAccountId`) se guarda en `accounts` **solo** el indicador
  `platformClabeOwner: true` si el correo está en la lista, y se borra si no.
  El correo no se guarda (ni su hash). Quitar un correo de la variable retira
  el permiso en el siguiente login de esa cuenta. Una cuenta creada sin
  Google (preview) nunca lo tiene.
- **Cómo queda la cuenta del dueño.** `bank: { status: "activa", updatedAt }`
  sin `peyId` en la misma escritura del alta (o del `PATCH`, que reemplaza
  `bank` completo y quita un `peyId` anterior). No se llama a pey: el worker
  solo reclama `por-registrar`, `registrando` y `pendiente`.
  `receivingBankAccount` da `undefined` sin `peyId`, así que sus cobros van a
  `PEY_BANK_ACCOUNT_ID`, que es esa misma CLABE, y el webhook los acepta por
  esa cuenta. `GET /v1/me` muestra `bank.status: activa` («Tu CLABE está
  activa…», `canRetry: false`) y el reintento responde 409 como cualquier
  activa. Cambiar solo el titular de la reservada la deja igual (no se
  registra otra vez).
- **Log y eventos.** Ni la CLABE, ni su hash, ni correos.

**Mongo: sin colecciones ni permisos nuevos.** Un índice nuevo en `accounts`
(CREATE_INDEX ya está en api y worker) y un campo `platformClabeOwner` que
escribe el api (UPDATE ya está).

## D23 · Entrar con correo, solo para usuarios de prueba

**Por qué.** El cliente OAuth de Google sigue en modo de prueba: solo entran
las cuentas dadas de alta como usuarios de prueba en Google Cloud Console.
Quien evalúa el producto (por ejemplo, el jurado de un hackathon) sin estar en
esa lista no puede entrar. Enmienda D19: **Google sigue siendo la forma
principal**; con correo y contraseña entran solo los usuarios de prueba que el
operador configura. No hay registro con contraseña ni recuperación.

**Configuración.** `TEST_LOGIN_USERS` (solo el api): JSON con a lo más 5
`{ "email": "<minúsculas>", "hash": "scrypt$N$r$p$<sal>$<hash>" }`. El hash es
`crypto.scrypt` de Node (sal y hash en base64; N potencia de 2 entre 2^14 y
2^17, r 8–16, p 1–4, sal 16–64 bytes, hash 32–64 bytes); por omisión
N=32768, r=8, p=1, sal de 16 y hash de 32 bytes. La contraseña nunca entra al
repo, al CI ni a la configuración: el operador corre localmente
`node scripts/test-login-hash.mjs` (la pide sin mostrarla, dos veces, o la lee
de stdin) y copia solo el hash. Una variable mal formada detiene el arranque con
`Revisa TEST_LOGIN_USERS`, sin repetir el valor. Con usuarios pero sin
`BUSINESS_SIGNUP=on` queda apagado (lo dice una línea al arrancar).

**Contrato.**

- `GET /v1/auth/methods` → `200 { "google": <bool>, "password": <bool> }`.
  `password` es true solo con al menos un usuario de prueba (y alta abierta).
- `POST /v1/auth/password` `{ email, password, deviceLabel? }` (sin otras
  llaves; cuerpo de 2 KiB como máximo) → `200` con el mismo `TokenPair` que el
  canje de Google (`scope: operator|signup`), así que alta, refresh, sesiones y
  salir no cambian. Errores con el sobre de siempre
  (`{ "error": { "code", "message" } }`): `401 invalid_credentials` (correo
  desconocido o contraseña equivocada: misma respuesta y mismo scrypt para los
  dos; una contraseña fuera de 8–200 caracteres también), `429 rate_limited`
  (topes `password.ip` 20/min y 100/h, `password.email` 5/min y 30/h, en
  `app_rate_limits`; y el tope diario del alta, con `Retry-After: 3600`), `404
  password_login_disabled` sin usuarios de prueba, `400 bad_request`, `413`.

**Identidad.** La cuenta del usuario de prueba es
`passwordAccountId = sha256(["encorto.password.account.v1", BUSINESS_ID,
correo])`: otro espacio de nombres que `googleAccountId` y `googleOperatorId`,
así que nunca coincide con una cuenta de Google ni con la operadora fija de
`BUSINESS_OPERATOR_EMAILS`, aunque el correo sea el mismo (esa operadora fija
es un privilegio solo de Google). Primera vez: prospecto (`accounts.touch` con
teléfono `""`, mismo tope diario) y sesión `signup`; tras
`POST /v1/signup/confirm`, cuenta activa normal (el worker la reconoce como a
cualquier otra) y sesión `operator`. No se vincula nada en `web_identities`: el
id sale del correo configurado. El correo de un usuario de prueba **no** es un
correo verificado por Google y no cumple ninguna regla que pida uno: en
particular, entrar con contraseña nunca escribe `platformClabeOwner` (D22),
así que un usuario de prueba cuyo correo esté en `PLATFORM_CLABE_OWNER_EMAILS`
recibe `clabe_taken` con la CLABE reservada.

**Log.** Nada con correos, contraseñas ni hashes. Un intento fallido deja a lo
más una línea por minuto: `api: password_login_failed` (`rateLimitedLog`).

**Permisos de Mongo: ninguno nuevo.** `accounts` (FIND/INSERT/UPDATE que ya
usa el alta), `app_sessions` y `app_rate_limits`. Sin colecciones ni índices
nuevos.

**Retiro.** Quitar `TEST_LOGIN_USERS` apaga la ruta (404). Las sesiones ya
abiertas siguen hasta que venzan o se revoquen.

## D24 · La invitación atorada sale sola; reintentar no duplica; cancelar sin pagar

**Por qué.** En producción, con las plantillas sin aprobar: el `Cobrar`
aprobado no le llegó al cliente (ventana cerrada) y quedó `offered`; «¿Podemos
volver a intentarlo?» creó un segundo cobro igual; el cliente escribió, pero su
número también estaba en `BUSINESS_OPERATOR_PHONES` y recibió el aviso de D16
en vez de su invitación; «Recuérdale» respondió «No se programó» (solo
recordaba cobros `pending`), y la profesional no podía cancelar (`cancel` solo
aceptaba borradores y el asistente tenía prohibido proponerlo).

**A. Invitación pendiente.** Si la invitación no sale (ventana cerrada y sin
plantilla), el worker marca `flow.offerPending: true` en el mismo cobro
(`markOfferPending`; solo `offered` en el paso `offer`). En cada ciclo de
mantenimiento, `deliverPendingOffers` toma esos cobros (cita futura, sin
cancelar), por cliente: sin permiso o con BAJA quita la marca y no manda nada;
con la ventana cerrada (y sin plantilla aplicable) no hace nada ni deja log;
con canal, desmarca (el desmarcado es el reclamo: una sola vez) y manda cada
invitación en orden de cita, una por cobro. Un duplicado idéntico (mismo
cliente, mismo instante y mismos montos) de otra invitación ya enviada o recién
enviada no se manda. Si el cliente escribe y su flujo le contesta con la
invitación, la marca se quita ahí (no sale doble). `advanceFlow` y `cancel`
también la quitan. Se eligió el ciclo de mantenimiento (no cambiar
`patient_inbox`): cubre el «Hola» que solo registra la hora, el que entra al
flujo y una plantilla que se apruebe después.

**B. Un cliente que también es operadora sigue siendo cliente.** En el webhook
de Kapso, si el teléfono tiene una cita abierta (`patientOwner`, cualquier
`flow.step` distinto de `closed`, incluida una invitación pendiente) gana el
camino del cliente para todo (botones, texto, dígitos) y no sale el aviso de
D16. Sin cita abierta, la operadora sigue como siempre (se guarda la hora de la
ventana y recibe el aviso). BAJA se atiende antes que todo, igual que antes.
`isOperator` ya no se usa y se quitó.

**C. «Recuérdale» de un cobro `offered`** reenvía la invitación ahora por el
mismo canal que al aprobar (plantilla → ventana → pendiente como en A) y lo
dice: «Le reenvié a *X* la invitación…» o «La invitación queda lista: le
llegará en cuanto te escriba por WhatsApp.». Si el cliente ya está eligiendo
cómo pagar (otro paso), no se reenvía. Los `pending` siguen igual. Un
recordatorio que no se programa ahora dice por qué y el paso queda `failed`.

**D. Reintentar no duplica.** `liveTwin`: otro cobro del mismo cliente para el
mismo instante de cita en `offered`, `sending`, `pending` o `unknown`
(`rejected`, `expired` y `cancelled` no cuentan: ahí sí va uno nuevo). Al
preparar el plan (`buildPlanSteps`, asistente y `POST /v1/plans`) el `Cobrar`
se cambia por `Recordar` del cobro existente (`offered` → reenvía la
invitación; `pending` → recordatorio de pago a los 11 min) o va a «Me falta»
(`sending`, `unknown`). Al ejecutar (`approveCharges`) se revisa otra vez: un
borrador con gemelo vivo se cancela y se reofrece el existente («*X* ya tiene
un cobro para su cita del …; no creé otro.»).

**E. Cancelar.** `CANCELLABLE_STATUSES`: `draft`, `offered`, `pending`,
`unknown`, `rejected`, `expired`; solo quien lo preparó. Nunca `verified`;
`sending` espera a que pey conteste. Misma regla en
`POST /v1/charges/{id}/cancel` (409 con el motivo) y en el paso nuevo
`cancel` del plan (`Cancelar ID`), que el asistente ya puede proponer cuando
ella lo pide; como todo paso, solo con su aprobación. Al cancelar, una sola
escritura deja `cancelled`, cierra el flujo (`closed`) y quita la invitación
pendiente. Si ya había un cobro CoDi en pey (`pending`, `unknown`, `expired`)
no se puede retirar del banco del cliente y el texto lo dice: si de verdad se
paga, el pago **cuenta** (`paymentMatches` y `settle` aceptan `cancelled`
solo con el mismo `transactionId` guardado; webhook firmado y consulta `PAID`
igual que siempre). Un `unknown` sin `transactionId` que se paga tarde queda
para revisión, nunca se acredita a ciegas.

**Mongo: sin colecciones, índices ni permisos nuevos.** Solo el campo
`flow.offerPending` en `payment_charges`, que escribe el worker (UPDATE ya
aplicado). El api sigue sin escribir cobros: cancelar desde la app sigue
pasando por `app_charge_requests`.

**Contrato (aditivo).** `PlanStep.kind` gana `cancel`; `POST /plans` acepta
`Cancelar <chargeId>`; la descripción de `POST /charges/{id}/cancel` lista los
estados y los mensajes del 409.

## D25 · Plantillas con hora: confirmación de citas de hoy y recordatorios

**Por qué.** Meta aprobó `confirmacion_cita` («…confirmar tu consulta de hoy a
las {{3}}…») y siguen pendientes `cita_apartado`, `recordatorio_cita`
(«mañana a las {{3}}») y `recordatorio_confirmacion` («de hoy a las {{3}}
sigue sin confirmar»). El recordatorio mandaba la fecha completa en la
variable de hora y no había dónde poner la plantilla de hoy.

**Decisión.**

- **Invitación (`offerToPatient`), por día desde D35:** cita **hoy** en la
  zona del negocio (America/Mexico_City) que aún no pasa → la de citas de hoy
  (`apartarHoy`) si está configurada, aunque `apartar` también lo esté; si
  no, `apartar`. Cualquier otro día → `apartar`. Sin plantilla que aplique →
  texto libre con la ventana abierta → si no, queda pendiente (D24). La de
  hoy nunca sale para otro día. Si es la única plantilla y la cita es otro
  día, el motivo dice «la plantilla aprobada solo sirve para citas de hoy»
  (no «aún no está aprobada»).
- **Recordatorio de asistencia (`sendConfirmation`):** `recordatorio` solo si
  la cita es **mañana**; `recordatorioHoy` solo si es **hoy**; si no aplica,
  texto libre con ventana o `patient_unreachable`, como antes.
- Las plantillas de 3 variables reciben **solo la hora** («17:00», 24 h, zona
  del negocio). `apartar` sigue con 4 variables (nombre, negocio, fecha y hora,
  monto).
- Los botones de la plantilla llevan como payload los mismos ids del flujo: el
  toque abre la ventana y el flujo sigue con anticipo/total y CoDi como
  mensajes libres.

| Plantilla en Kapso (es_MX) | Estado | Variable de entorno (worker; las de invitación también en el api, D26) | Ranura | Variables | Botones (payload) |
| --- | --- | --- | --- | --- | --- |
| `confirmacion_cita` | Aprobada | `KAPSO_TEMPLATE_CITA_HOY` | `apartarHoy`: invitación de una cita de hoy (gana sobre `apartar`, D35) | {{1}} nombre de pila, {{2}} negocio, {{3}} hora `HH:MM` | «Sí, confirmo» → `pac_pagar` (apartar); «Necesito reagendar» → `pac_cambiar` (cambiar horario) |
| `cita_apartado` | Aprobada | `KAPSO_TEMPLATE_CITA` | `apartar`: invitación de otro día (y de hoy solo si no hay `apartarHoy`, D35) | {{1}} nombre, {{2}} negocio, {{3}} fecha y hora, {{4}} monto o «anticipo o total» | «Sí, confirmo» → `pac_pagar`; «Necesito cambiar» → `pac_cambiar` |
| `recordatorio_cita` | Aprobada | `KAPSO_TEMPLATE_CITA_RECORDATORIO` | `recordatorio`: día anterior (solo si la cita es mañana) | {{1}} nombre, {{2}} negocio, {{3}} hora `HH:MM` | «Ahí estaré» → `pac_vengo` (confirma); «Necesito cambiar» → `pac_cambiar` |
| `recordatorio_confirmacion` | Aprobada | `KAPSO_TEMPLATE_CITA_RECORDATORIO_HOY` | `recordatorioHoy`: cita de hoy pagada y sin confirmar (no si pagó en las 24 h previas, D36); desde D30 también la invitación de hoy sin contestar | {{1}} nombre, {{2}} negocio, {{3}} hora `HH:MM` | «Sí, confirmo» → `pac_vengo` (pagada) o `pac_pagar` (sin contestar, D30); «Necesito reagendar» → `pac_cambiar` |
| `pago_confirmado` | Aprobada | `KAPSO_TEMPLATE_YA_CAYO` (solo worker) | «¡Ya cayó!» a la profesional, además del push (D7, D34) | {{1}} alias del paciente, {{2}} importe, {{3}} pagos confirmados de hoy, {{4}} pagos de hoy | — |

Las cinco están aprobadas por Meta y configuradas en producción (actualizado
después de D35; el «Por qué» de arriba es de cuando se decidió D25).

`KAPSO_TEMPLATE_RECORDATORIO` sigue siendo el recordatorio de **pago**
(`Recordar`), sin cambios. Una variable vacía o sin definir = plantilla no
configurada. Poner un nombre solo cuando Meta la aprobó.

## D26 · `clientChannel` en `GET /v1/me`

**Por qué.** El flujo del cliente está pensado para plantillas; la ventana de
24 h es un respaldo mientras Meta las aprueba. La app le pedía a la profesional
«que el cliente te escriba primero» aun con plantilla.

**Contrato (aditivo).** `Me.clientChannel`: `"template"` si hay una plantilla
de invitación configurada (`KAPSO_TEMPLATE_CITA` o `KAPSO_TEMPLATE_CITA_HOY`
con nombre no vacío); `"window"` si no (el cliente debe escribir primero). Sale
en `GET /v1/me`, `PATCH /v1/me` y `POST /v1/me/bank/retry`. Con `template`
una invitación todavía puede quedar pendiente (solo plantilla de hoy y cita de
otro día): el resultado del paso lo dice.

**Configuración.** El api lee esas dos variables (solo si tienen nombre; no
son secretos) en `readApiV1Config`. Deben tener el mismo valor en api y
worker: el stack `runtime` de en-corto-infra ahora las pasa a los dos
contenedores.

## D27 · Una cita que ya pasó no se cobra en silencio; el anticipo se ve (fijo o en %)

**Por qué.** En producción, a las 15:35 la profesional escribió «Puedes lanzar
el recordatorio» con un solo cliente registrado y sin cobros. El equipo
propuso `Cobrar $500 · hoy 14:00`, tomado de un evento viejo del calendario
(`agenda-merge.ts`): una cita 95 minutos en el pasado. Ella aprobó y al
cliente le llegó la invitación a una cita que ya había pasado. Además, las
cuentas del alta nueva tienen precio pero anticipo 0, así que el cliente solo
veía el total, y ella esperaba que eligiera entre anticipo y total.

**A. Cita que ya pasó (determinista).** `appointmentPast`
(`past-appointment.ts`): la cita empezó hace más de 15 minutos.

- Al preparar (`buildPlanSteps`: asistente y `POST /v1/plans`), un `Cobrar` de
  una cita pasada no se prepara: va a «Me falta» con «su cita de hoy a las
  14:00 ya pasó. ¿La cobro de todos modos o es para otra hora?» (en
  `POST /v1/plans`, si es lo único, 422 con ese texto). No hay paso nuevo: la
  confirmación es un campo opcional del mismo `Cobrar`, `| ya pasó`, que el
  modelo agrega solo si ella lo pide («cóbrala aunque ya pasó»); si da otra
  hora, el `Cobrar` va con esa hora. El paso guarda `pastOk` (`charge`) o
  `entry.pastOk` (`chargeNew`).
- Al ejecutar (`runPlanSteps`), si la cita ya pasó y el paso no trae `pastOk`,
  falla con «⚠️ La cita de *X* de hoy a las 14:00 ya pasó. ¿La cobro de todos
  modos o es para otra hora? No le mandé nada.» y no sale nada al cliente (el
  borrador vence solo).
- `agenda` separa las citas del calendario que ya pasaron y las lista «ya
  pasó» (cuentan en el total del día, no se proponen para cobrar).
- Prompt: «recordatorio»/«recuérdale» es de un cobro o cita existente; sin
  cobro, lo dice y pregunta. Nunca un `Cobrar` para una hora pasada.

**B. Anticipo visible cuando importa.**

- El alta pide el anticipo una vez (la app lo agrega). Para las cuentas que no
  tienen ninguno (ni en el alta ni en memoria), el servidor pone en el
  resumen del primer cobro sin anticipo «Sin anticipo: tu cliente verá solo el
  total. Si quieres pedir anticipo, dime por ejemplo «el anticipo es de
  200».» («tu paciente» en negocios de salud) y lo repite una vez en la
  respuesta del chat (la línea de la lista va sin él). No sale si el plan
  mismo trae un `Recuerda` del anticipo.
- El plan pendiente entra al modelo con la línea `→ Cobrar …` exacta de cada
  cobro, para que «el anticipo es de 200» lo vuelva a proponer igual con
  `| anticipo 200` (o `| anticipo 30%`, `| sin anticipo`), más `Recuerda
  Anticipo | …`. El plan nuevo reemplaza al pendiente, como cualquier
  corrección.
- Con anticipo > 0 y < total, el cliente ve «Anticipo $X» / «Total $Y»
  (`promptFor("amount")`); sin anticipo, va directo al total. El flujo del
  cliente no cambia.

**C. Anticipo en porcentaje (contrato aditivo).**

- `SignupInput` y el cuerpo de `PATCH /v1/me`: `depositPercent` (entero, 0–90,
  por omisión 0). A lo más uno de `depositMinor` y `depositPercent` puede ser
  > 0: si no, 422 `unprocessable` «Elige un anticipo fijo o un porcentaje, no
  los dos.»; fuera de rango o no entero, 422 «El anticipo en porcentaje debe
  ser un número entero de 0 a 90.» (mismo código que los demás errores de
  validación del perfil). En `PATCH`, mandar uno > 0 sin el otro pone el
  otro en 0.
- Respuestas (`Me.profile`, `SignupDraft`): `depositPercent` siempre (0 si no
  se usa); `depositMinor` sigue siendo el fijo (0 con porcentaje). Se guarda
  en `accounts.profile.depositPercent` (ausente = 0).
- Por cobro: `percentDeposit` = ese % del total de ESE cobro, redondeado al
  peso más cercano (mitad hacia arriba), mínimo $1 y estrictamente menor que
  el total; si no queda menor, sin anticipo. Se calcula al preparar y se
  guarda en el cobro como `depositMinor`: opciones del cliente, monto en pey y
  comprobantes no cambian. La tarjeta dice «anticipo $150.00 (30 %)».
  `datos_del_negocio.anticipo_habitual` dice «30 % del total».
- Orden de D21 igual: lo que ella dice para ese cobro → memoria → cuenta.
  Los planes de formulario (`POST /v1/plans`) siguen sin anticipo por omisión
  (llevan el que manda el formulario, ahora también `anticipo N%`).
- «pide 30 % de anticipo», «el anticipo es de 200», «ya no pidas anticipo»
  pasan por el `Recuerda Anticipo | …` de siempre. Al ejecutarse aprobado, el
  **worker** guarda el hecho en `business_memory` y, si la cuenta tiene
  perfil, cambia solo `accounts.profile.depositMinor` y
  `accounts.profile.depositPercent` (`AccountStore.setDeposit`,
  `saveDepositHabit`; un fijo mayor que el precio no se aplica). El rol del
  worker ya tiene UPDATE en `accounts` (escribe `bank`); el api sigue siendo
  el único que cambia el resto del perfil (`PATCH /v1/me`).

**Sin colecciones, índices ni permisos nuevos.** Campos nuevos: `pastOk` en
pasos de `assistant_plans` (worker y api ya escriben planes) y
`profile.depositPercent` en `accounts`.

## D28 · WhatsApp del cliente: leído, «escribiendo…», QR que Meta acepta y entregas fallidas

**Por qué.** El cliente escribía o tocaba un botón y no veía ni palomitas
azules ni «escribiendo…». Y en producción el QR CoDi nunca le llegó: pey
devuelve el PNG en escala de grises de 1 bit; Kapso lo aceptaba, pero Meta lo
rechazaba después (`failed`, 131053 «Media upload error — Image is invalid»),
el worker no se enteraba y el flujo quedaba en `waiting` sin QR.

**Leído y «escribiendo…».** Una sola llamada de la Cloud API, por el proxy de
Kapso que ya usamos (`POST https://api.kapso.ai/meta/whatsapp/v24.0/{phoneNumberId}/messages`,
`X-API-Key`):

```json
{"messaging_product":"whatsapp","status":"read","message_id":"<wamid>","typing_indicator":{"type":"text"}}
```

Marca el mensaje (y los anteriores) como leído y muestra «escribiendo…» hasta
la respuesta o ~25 s ([Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/typing-indicators/),
[Kapso](https://docs.kapso.ai/docs/whatsapp/send-messages/mark-read)). Lo manda
el **worker** (tiene la llave de Kapso; el api no la tiene y no se le da):

- mensaje del flujo de cita (`patient_inbox` en cola): al atenderlo, después
  de revisar permiso/BAJA y antes de preparar la respuesta, leído +
  «escribiendo…», una vez;
- mensaje que solo abre la ventana (D20, sin respuesta): solo leído, sin
  «escribiendo…», si el cliente sigue con permiso (con BAJA no se marca); el
  worker lo toma en cada ciclo, hasta 10 min después de recibido;
- nunca para números desconocidos ni la BAJA (no se guardan), ni para otro
  número de negocio (el receptor ya ignora otro `phone_number_id` y la llamada
  usa el nuestro).

Mejor esfuerzo: tiempo máximo 2.5 s, nunca lanza ni frena el flujo; una falla
deja como mucho una línea por minuto, sin el wamid ni texto:
`Patient read receipt failed: status=503 typing=true`.

**Dato guardado (aditivo).** `patient_inbox.waMessageId` (el `wamid…` que trae
el webhook, validado con `WA_MESSAGE_ID`). En los mensajes del flujo lo recibe
el worker al reclamarlo y se borra al terminar; en los de solo ventana, el
worker lo quita al tomarlo (`$unset` = reclamo único). Una entrega duplicada de
Kapso es el mismo documento: un solo acuse. Sin colección, índice ni permiso
nuevo (el worker ya tiene UPDATE en `patient_inbox`; usa el índice
`{mode, status, receivedAt}`).

**QR.** Antes de subirlo, el adaptador de Kapso convierte la imagen a lo que
WhatsApp acepta (`whatsapp-image.ts`, sin dependencias, con `node:zlib`):
PNG en gris de 1/2/4/8/16 bits, paleta (con `tRNS`), gris + alfa, RGB y RGBA de
16 bits → PNG RGB de 8 bits sin entrelazar (la transparencia sobre blanco).
JPEG y PNG RGB/RGBA de 8 bits pasan tal cual; se quita un prefijo
`data:image/…;base64,`. Un PNG entrelazado, con CRC roto o ilegible lanza
(`Patient image rejected before upload: Invalid image: <motivo> bytes=<n> magic=<hex>`,
nunca la imagen). Si la imagen no sale, el cliente recibe «No pude mandarte el
código QR. *Negocio* te contactará para cobrarte.» y la profesional
`payment_failed`; no se crea otro cobro (el QR ya existe en pey y vence solo).

**Entregas fallidas.** `whatsapp.message.failed` y `whatsapp.message.not_sent`
de nuestro número (payload v2, forma de
[Kapso](https://docs.kapso.ai/docs/platform/webhooks/event-types), leída a la
defensiva) responden 200 y dejan una línea:
`WhatsApp delivery failed: code=131053 title="Media upload error" to=***1111`.
`sent`/`delivered`/`read` siguen respondiendo 200 `ignored`; ninguno se lee
como mensaje entrante. Ligar un `failed` al cobro y avisar a la profesional
no se hizo: hoy no guardamos el wamid de lo que mandamos (pendiente si hace
falta).

## D29 · El cobro CoDi que vence: un aviso antes, uno al vencer y un solo recordatorio

**Por qué.** La solicitud CoDi (push o QR) vence a los 10 min en pey. Al
vencer nadie le decía nada al cliente; solo si escribía después le llegaba
«Tu cobro venció…». No hay reintento automático a propósito (una solicitud
vencida aún puede pagarse tarde y otra arriesga cobrar dos veces), y el número
de WhatsApp es nuevo: no puede insistir.

**Avisos** (mensaje libre dentro de la ventana de 24 h, abierta porque el
cliente acaba de tocar botones; sin ventana o con BAJA no sale nada y el aviso
no se gasta). Solo cobros del flujo en `waiting` con estado `pending` o
`expired`:

| Cuándo | Texto |
| --- | --- |
| 3 min antes de `expiresAt` (hasta 30 s antes) | Push: «Tu cobro CoDi vence en unos minutos. ¿Sigues ahí? Ábrelo en tu banco y toca *Pagar*.» · QR: «Tu código QR vence en unos minutos. ¿Sigues ahí? Ábrelo desde tu app del banco → CoDi → leer QR.» |
| Primer ciclo desde 1 min después de vencer | «Tu cobro CoDi venció sin pagarse. ¿Qué prefieres?» (QR: «Tu código QR…») con «Mandar otro código» (solo push y bajo el tope), «Pagar después», «Cambiar la cita» |
| 15 min después del anterior, sin respuesta | «¿Seguimos con tu pago? …» con los mismos botones, y la profesional recibe `payment_unanswered`. Después, nada más |

Cada aviso se **reclama** en el cobro antes de mandarlo
(`claimCodiNotice`, condicionado a la misma `expiresAt`): una sola vez aunque el
worker se reinicie o dos ciclos se crucen. Un pago verificado (estado
`verified`), una cancelación o «Pagar después» lo detienen todo. Pasadas 2 h
del vencimiento ya no se avisa.

**Botones.**

- «Mandar otro código» (`pac_otro_codigo`): primero se consulta a pey la
  solicitud anterior (`gateway.get(transactionId)`). PAID → no se crea otra y
  se le dice «Tu pago ya aparece en el banco. En cuanto se confirme te aviso
  por aquí.»; el cobro **no** se acredita con esa consulta: cuenta, como
  siempre, con el webhook firmado + consulta PAID. Sin respuesta o con otro
  id → no se crea otra: «No pude revisar tu código anterior. Para no cobrarte
  dos veces, *Negocio* te contactará.» y `payment_unknown`. Sin pagar → otra
  solicitud por el mismo medio en el **mismo** cobro (`restartCodi`:
  `pending`/`expired` → `sending`, 10 min nuevos, se quitan los ids de la
  anterior; un pago tardío de la anterior ya no coincide y queda en revisión,
  nunca cuenta solo). Máximo 2 por cobro; después el botón ya no aparece y un
  botón viejo responde «Ya te mandé varios códigos. Para no cobrarte de más,
  *Negocio* te contactará.» con `payment_unanswered`. Un QR no se puede
  consultar en pey antes de pagarse, así que tras un QR el botón no se ofrece.
- «Pagar después» (`pac_pagar_despues`): «Va. Cuando quieras pagar, escríbele
  a *Negocio*.», `payment_unanswered` (una vez) y ningún aviso más.
- «Cambiar la cita» (`pac_cambiar`, el de siempre): el camino de reagendar de
  siempre y sin más avisos. Al aprobarse el cambio, un cobro con solicitud CoDi
  ya creada sigue en `waiting` (antes volvía a `offer`, donde ya no podía
  pagar).

Si el cliente escribe otra cosa tras el aviso de vencimiento, se le repite la
pregunta con sus botones.

**Datos guardados (aditivos, los escribe el worker).** `payment_charges.flow.codi`:
`warnedAt`, `expiredAt`, `nudgedAt`, `retries`, `later`. Sin colección, índice
ni permiso nuevo.

**Contrato.** Un valor nuevo, aditivo, en `PatientAlertKind`:
`payment_unanswered` (push «Cobro sin pagar»: «El cobro CoDi de un cliente
venció sin pagarse. Decide si recordarle, cancelarlo o dejarlo así.»). La app
y el dashboard deben actualizar su copia de `openapi.yaml` y darle etiqueta;
los clientes ya ignoran los valores que no conocen. Su «recuérdale» sigue
pasando por aprobación.

## D30 · Cita sin confirmar: se le pregunta una vez, un aviso y un solo recordatorio

**Por qué.** La profesional quiere saber a tiempo cuándo una cita sigue sin
confirmar, para liberar el espacio. El número de WhatsApp es nuevo: **a lo más
un recordatorio al cliente por situación**, nunca insistir.

**Qué es «sin confirmar».** El cobro está `offered` en el paso `offer`: el
cliente recibió (o tiene pendiente, D24) la invitación y no ha tocado
«Confirmar y apartar» (`pac_pagar`) ni «Necesito cambiar». Empezar a pagar
(cualquier otro paso), pagar (`pending`/`verified`), pedir cambio
(`reschedule`/`moving`), cancelar o que la cita ya pase lo saca de ahí. Un
cobro pagado nunca está sin confirmar (su recordatorio de asistencia es el de
siempre, D25).

**A. La pregunta, una vez por cuenta.** El primer ciclo de mantenimiento en
que la cuenta tiene una cita sin confirmar en las próximas 24 h y aún no
decide, el worker reclama `accounts.settings.unconfirmedOfferAt` (solo si no
existe y ella no ha decidido) y el equipo le escribe en el chat de la app
(historial + `chat.message`, con push «Te respondió el asistente»):

> ¿Te gustaría que te avise cuando una cita no ha sido confirmada 2 horas antes
> de la hora, para liberar el espacio? Respóndeme «Sí, avísame» (o dime 1, 2 o
> 3 horas antes) o «No por ahora».

El chat no tiene respuestas rápidas: es texto que ella contesta. Las cuentas
fijas (sin documento en `accounts`) no reciben la pregunta ni el aviso.

**B. Su respuesta, sin el modelo.** Antes del planner (también en preview y sin
LLM), `unconfirmedQuickReply` (`unconfirmed-reply.ts`) entiende:

| Ella escribe | Plan que se propone |
| --- | --- |
| «Sí, avísame» (solo con la pregunta abierta) | `Recuerda Citas sin confirmar \| avisarme 2 h antes si una cita sigue sin confirmar` |
| «Sí, avísame 3 horas antes», «avísame 1 hora antes si no confirman» | igual con 3 o 1 h |
| «No por ahora» (solo con la pregunta abierta), «ya no me avises de citas sin confirmar» | `Recuerda Citas sin confirmar \| no avisarme de citas sin confirmar` |
| Otro número de horas («avísame 5 horas antes si no confirman») | Ningún plan: «Puedo avisarte 1, 2 o 3 horas antes. ¿Cuántas prefieres?» |

Un «sí» o «no» suelto no cuenta (puede ser respuesta a otra cosa). Sin
«sin confirmar»/«no confirman» solo vale si ya se le preguntó o ya decidió y
la frase es corta («avísame 3 horas antes»). El modelo también lo propone
(regla «CITAS SIN CONFIRMAR» de la persona). Es el mecanismo de D27: al
aprobar, el **worker** guarda el hecho en `business_memory` y cambia solo
`accounts.settings.unconfirmedAlertHours` (`setUnconfirmedAlert`,
`saveUnconfirmedHabit`). El api lo cambia por `PATCH /v1/me`.

**C. El aviso.** Con el aviso activo (1, 2 o 3 h), cada ciclo el worker toma
las citas sin confirmar de las próximas 24 h (`unconfirmedDue`) y, cuando
`ahora ≥ cita − horas`, la cita aún no pasa y la invitación le llegó hace al
menos 30 min (`flow.offeredAt`, D35; antes de eso no hace nada ni marca
nada y lo revisa en el ciclo siguiente), **reclama** el cobro antes de
mandar nada (`claimUnconfirmed`: `offered`, paso `offer`, sin cancelar, misma
`appointmentAt` y `flow.unconfirmed.appointmentAt` distinta). Una sola vez por
cita aunque el worker se reinicie; si la cita se mueve, la hora nueva cuenta
como otra cita. Luego:

1. **Al cliente, un mensaje** (después de revisar permiso/BAJA): plantilla
   `recordatorioHoy` (`KAPSO_TEMPLATE_CITA_RECORDATORIO_HOY`, Meta
   `recordatorio_confirmacion`: «Hola {{1}}, tu consulta con {{2}} de hoy a las
   {{3}} sigue sin confirmar. ¿Confirmas tu asistencia?») solo si la cita es
   hoy, con botones `pac_pagar` («Sí, confirmo»: sigue con anticipo/total) y
   `pac_cambiar`; si no, mensaje libre con la ventana de 24 h abierta («Hola
   Valeria 👋 Tu cita en *Negocio* de hoy a las 17:00 sigue sin confirmar.
   ¿Confirmas tu asistencia?» con los mismos botones); si no, nada (sin
   `patient_unreachable` ni log). Tampoco sale si su invitación sigue
   pendiente (`offerPending`), si hoy ya recibió otro recordatorio de esa
   cita (abajo) o si ya escribió después de la invitación (`client_replied`,
   D35).
2. **A ella:** `patient.alert` `appointment_unconfirmed` con `chargeId`,
   `alias` y `appointmentAt` (push «Cita sin confirmar» · «Valeria Ruiz no ha
   confirmado su cita de las 17:00. ¿Le recuerdo, liberas el espacio o la
   dejas así?») y un mensaje del equipo en el chat (con `chat.message`
   `push: false`, para no mandar dos push):

> ⏰ Valeria Ruiz no ha confirmado su cita de hoy a las 17:00. Le mandé un
> recordatorio por WhatsApp para que confirme.
> ¿Liberas el espacio o la dejas así? Respóndeme «libera el espacio» o
> «déjala así».

   (o «No le escribí: no te ha escrito en las últimas 24 horas y la plantilla
   de recordatorio aún no está aprobada.», «No le escribí otra vez: hoy ya
   recibió un recordatorio.», «No le escribí otra vez: ya contestó después de
   su invitación, pero no confirmó.», «No le escribí: no tiene permiso para
   mensajes.», «Su invitación todavía no le llega…»). Desde D35, solo cuando
   **no** le llegó un recordatorio se ofrece también «recuérdale»: «¿Le
   recuerdo, liberas el espacio o la dejas así? Respóndeme «recuérdale»,
   «libera el espacio» o «déjala así».» El push dice «¿Liberas el espacio o
   la dejas así?» en ambos casos.
3. **Lo que elija**, por el camino determinista y con aprobación:
   «recuérdale» → `Recordar ID` (reenvía la invitación, D24; permitido porque
   lo pide ella); «libera el espacio» → `Cancelar ID` (D24); el texto le
   pide borrar ella el evento del calendario (no hay paso para borrar
   eventos y no se construyó) y avisarle al cliente si hace falta; «déjala
   así» → nada. Si hay varias citas avisadas, pregunta de quién («recuérdale
   a Valeria»). Si no hay ninguna avisada, la frase sigue al modelo.

**Un solo recordatorio por cita y por día.** `remindedToday` mira lo guardado
en el cobro, en el día del negocio (America/Mexico_City):

| Lo que pudo recibir el cliente de esa cita | Dónde queda | ¿Bloquea el recordatorio de D30? |
| --- | --- | --- |
| Invitación a apartar (al aprobar) | flujo `offer`, `flow.offeredAt` (D35) | No: es la invitación, no un recordatorio; pero el aviso entero espera 30 min desde que le llegó (D35) |
| Invitación reenviada (`Recordar` de un cobro `offered`) o que salió tarde (pendiente, D24) | `flow.reofferedAt` (nuevo) | Sí, si fue hoy |
| Avisos del cobro CoDi (D29) | `flow.codi.warnedAt/expiredAt/nudgedAt` | Sí, si fue hoy (no aplica a `offer`, se lee por regla general) |
| Recordatorio de pago (`Recordar` de un cobro `pending`) | `reminderAt` con `reminderState` ≠ `queued` | Sí, si fue hoy |
| Recordatorio del día anterior (D25) | `flow.reminded` | No aplica: solo citas pagadas |
| Recordatorio de cita sin confirmar (D30) | `flow.unconfirmed.remindedAt` | Es el único; nada automático le sigue |

Después del de D30 no sale ningún otro automático para esa cita: los únicos
automáticos de un cobro `offered` son la invitación pendiente (si está
pendiente, D30 no le escribe) y este. Un «recuérdale» de ella sí sale.

**Datos guardados (aditivos).**

- `payment_charges.flow.unconfirmed` = `{ appointmentAt, alertedAt,
  remindedAt?, client }` (`client`: `template`, `window`, `no_channel`,
  `already_reminded`, `no_consent`, `offer_pending`, `client_replied` desde
  D35), `payment_charges.flow.reofferedAt` y `payment_charges.flow.offeredAt`
  (D35). Los escribe el worker; `remindedAt` es
  el reclamo (si WhatsApp no lo acepta no se reintenta, y el chat lo dice).
- `accounts.settings.unconfirmedAlertHours` (0–3; lo escriben el api con
  `PATCH /v1/me` y el worker con el `Recuerda` aprobado) y
  `accounts.settings.unconfirmedOfferAt` (worker). Escrituras de un solo
  campo: no compiten con el `PATCH` del perfil.

Sin colección, índice ni permiso de Atlas nuevo: el worker ya tiene UPDATE en
`payment_charges`, `accounts` (D27) y `chat_messages` (D6); el api ya tiene
UPDATE en `accounts` y sigue sin escribir cobros (`readOnlyPayments` bloquea
los métodos nuevos). `unconfirmedDue` usa el índice `{ businessId, mode,
status, … }`.

**Contrato (aditivo).** `Me.unconfirmedAlertHours` (0–3, siempre presente; 0
= apagado) en `GET`/`PATCH /v1/me` y `POST /v1/me/bank/retry`; el cuerpo de
`PATCH /v1/me` acepta `unconfirmedAlertHours` solo o junto con el perfil
(otro valor: 422 «El aviso de citas sin confirmar es 0 (apagado), 1, 2 o 3
horas antes.»). `PatientAlertKind` gana `appointment_unconfirmed`; el evento
`patient.alert` suma `alias` y `appointmentAt` opcionales; `chat.message`
suma `push: false` opcional. **App y web:** actualizar su copia de
`openapi.yaml`, mostrar el interruptor (apagado/1/2/3 h) con `PATCH /v1/me`,
dar etiqueta a `appointment_unconfirmed` (abrir el cobro o el chat) y mostrar
los mensajes del equipo que llegan sin que ella escriba.

**Recortado.** Respuestas rápidas en el chat (no existen; es texto), borrar el
evento del calendario al liberar el espacio, avisarle al cliente al cancelar,
cuentas fijas sin documento en `accounts`, y un interruptor por cita.


## D31 · Cobro CoDi sin respuesta clara de pey: sin alarma y vence solo

**Por qué.** Si pey no contesta claro al crear el cobro (timeout de 8 s,
código HTTP inesperado o respuesta con otra forma), el cobro queda `unknown`,
pero la solicitud pudo llegar al banco del cliente. Antes se le decía al
cliente «No pude mandarte el cobro» (falso si sí llegó) y la profesional
recibía `payment_unknown` («No sé si el cobro llegó»), una duda que ella no
puede resolver.

**Ahora.**

- Al cliente: «Te mandé tu cobro CoDi de *$X*. Si te aparece en tu banco,
  toca *Pagar*; vence en 10 min. Si no te aparece, al vencer te ofrezco
  otro.» Ningún push a la profesional en ese momento.
- Si paga, el webhook firmado lo concilia (`settle` ya aceptaba `unknown`).
- Si no, el worker (`expireUncertain`) lo pasa a `expired` cuando su
  `expiresAt` pasó hace más de `UNCERTAIN_GRACE_MS` (2 min): un CoDi vencido
  ya no se puede pagar y el webhook de un pago llega en segundos. Desde ahí
  sigue D29: aviso de vencido con «Mandar otro código» y, sin respuesta,
  `payment_unanswered`.
- «Mandar otro código» se permite para un push vencido sin `transactionId`
  (solo pasa por este camino): no hay a quién preguntarle por la solicitud
  anterior y ya no se puede pagar. Si un pago tardío sí entra, `settle`
  acepta `expired` como siempre.
- El rechazo explícito de pey ya no termina en «No pude mandarte el cobro»:
  desde D33 el cliente puede seguir con QR u otro celular (con
  `payment_failed` a la profesional). `payment_unknown` queda para cuando pey no contesta al
  revisar una solicitud con `transactionId` (D29).
- Logs: `pey codi.pn: charge=<8> unknown http=… ms=…` al crear y
  `pey codi: charge=<8> unknown→expired` al vencer.

## D32 · Corregir la cita en el chat no deja vivo el cobro del plan corregido

**Por qué.** En producción la profesional escribió tres mensajes seguidos para
la misma cita del mismo paciente («Crea una cita a las 8 para mamá…», «Es para
las 8 p.m.», «Hoy a las 9 p.m. y lánzale la confirmación»). Aprobó cada plan
antes de escribir el siguiente, así que se ejecutaron los tres: tres cobros
vivos, dos con la invitación pendiente (D24), y cuando el paciente abrió la
ventana de 24 h `deliverPendingOffers` le mandó las dos de golpe, más la de la
última. El reemplazo de planes (`savePlan` marca `supersededAt`) solo impedía
aprobar un plan viejo; no deshacía lo que ya había ejecutado.

**Ahora.**

- Cada paso `charge`/`chargeNew` ejecutado guarda en su resultado el cobro
  que creó o aprobó (`PlanStepResult.chargeId`). No cambia el contrato: la app
  solo ve `state` y `result`.
- Cadena de correcciones (`replacedPlanChain`, `use-cases/replaced-plan.ts`):
  los planes que el plan en ejecución reemplazó, directa o indirectamente
  (A ← B ← C), donde cada eslabón tiene `supersededAt` igual al `createdAt`
  del siguiente (así lo guarda `savePlan` en Mongo; el fake en memoria ahora
  también), es de la operadora (no un «Mover cita» de paciente) y se creó a lo
  más `CONVERSATION_MS` (30 min) antes. Un plan viejo que solo quedó
  reemplazado por uno nuevo horas después no cuenta como corregido.
- Cuando un paso de cobro del plan nuevo deja un cobro vivo (`offered`,
  `sending`, `pending`, `unknown`; también si su invitación quedó pendiente),
  el worker cancela los cobros que creó esa cadena **para el mismo paciente**
  (mismo teléfono) que siguen en `draft`/`offered` **sin** `transactionId` ni
  `codiId` (nada en pey). Usa el mismo `store.cancel` del paso «Cancelar»
  (D24): cierra el flujo y quita la invitación pendiente. Corre en el worker
  (`runQueuedPlan` y el «Sí»), nunca en el api.
- El resultado del paso lo dice en una línea: «Cancelé la cita anterior de
  Mamá (mié 16 de dic, 08:00).».
- No se toca: otro paciente, un plan fuera de la cadena, un cobro ya en CoDi
  o pagado, ni el gemelo de D24 (si el paso solo reutilizó un cobro vivo de la
  misma cita, su borrador se cancela y no se cancela nada más).
- `deliverPendingOffers` relee el cobro después de reclamar la marca: una
  invitación de un cobro cancelado (o que ya no está en `offer`) nunca sale,
  aunque se haya leído antes de cancelarse.

**Límite conocido.** No hay forma estructural de distinguir «corrige la cita»
de «agenda otra cita para el mismo paciente» si se piden en mensajes
separados dentro de 30 min y cada plan se aprueba por separado: el segundo
cancelaría el primero (y lo dice en su resultado). Para dos citas del mismo
paciente, que vayan en el mismo mensaje/plan.

## D33 · Push CoDi rechazado: seguir con QR u otro celular en el mismo cobro

**Por qué.** pey contestó HTTP 400 `CREATE_CODI_PN_ERROR` al crear un push:
típicamente el celular no está registrado en CoDi. El cliente solo leía «No
pude mandarte el cobro. X te contactará.» y el cobro quedaba muerto, aunque el
flujo ya sabe cobrar por QR o a otro celular.

**Ahora.**

- En `sendCodi`, si el push vuelve `rejected`, el store reabre **el mismo
  cobro** (`reopenRejectedCodi`): solo un push `rejected` en `waiting` sin
  `transactionId` ni `codiId` pasa a `offered` en el paso `method` con
  `flow.codi.retries` + 1. Es un reclamo único (CAS) y comparte el tope de
  `MAX_CODI_RETRIES` (2) con «Mandar otro código» (D29).
- Al cliente: «No pude mandarte el cobro CoDi al *55 •••• 5678*: ese número no
  lo recibió (puede que no tenga CoDi activado). No se te cobró nada. ¿Cómo
  quieres seguir?» con «Código QR» (`pac_qr`) y «Usar otro número»
  (`pac_tel_otro`; ahora también vale en el paso `method`). Desde ahí sigue el
  flujo de siempre: `startPayment` → QR o push al celular nuevo.
- Sin doble cobro: un push rechazado no creó nada en pey, y el reintento usa el
  mismo cobro (un solo id; nunca un segundo cobro).
- A la profesional, `payment_failed` como antes. Con el tope alcanzado (o un
  store sin el método) queda el texto anterior «No pude mandarte el cobro. X te
  contactará.».
- `unknown` (pey no contestó claro) no se reabre: sigue D31.
- El log del adaptador (`pey codi.pn: charge=<8> …`) no cambia: sin teléfonos.

## D34 · «¡Ya cayó!» por plantilla con «Van X de N» (`pago_confirmado`)

**Por qué.** La plantilla aprobada en Meta es `pago_confirmado` (es_MX,
UTILITY, sin botones): «¡Ya cayó! El banco ya confirmó el pago de {{1}} por
{{2}} de su consulta de hoy. Con este van {{3}} de {{4}} pagos confirmados en
tu agenda del día.» El worker mandaba solo dos variables (alias e importe), y
Meta rechaza una plantilla con variables de menos.

**Ahora.**

- `createKapsoYaCayoSender` manda 4 variables en orden: alias, importe
  («$550», «$1,200», «$550.50»: `templateAmount`), confirmados y total.
- El conteo es una consulta del store de cobros (`PaymentStore.dayTally`,
  Mongo y fake), no del worker: cobros del consultorio cuya cita cae **hoy**
  en la hora del centro de México (`appointmentAt` se compara como instante;
  el índice `{ businessId, mode, appointmentAt }` acota de ayer a mañana).
  `{{3}}` = `verified` (incluye este pago). `{{4}}` = todos menos
  `cancelled`, `expired` y `draft` (un borrador nunca se aprobó ni le llegó al
  cliente). La regla vive en `dayTallyCounts` (dominio) y la usan ambos.
- `yaCayoTally` asegura al menos 1 confirmado y nunca más confirmados que el
  total.
- **Si contar falla, no sale la plantilla** (nunca un «Van X de N» inventado:
  «1 de 1» sería falso con más citas). El push y el SSE de `payment.verified`
  ya salieron antes de la plantilla, así que el aviso se cierra como si no
  hubiera plantilla (`accepted` con app; `pending` sin outbox, que con
  `API_V1=on` obligatoria no pasa).
- `KAPSO_TEMPLATE_YA_CAYO` debe apuntar a `pago_confirmado` (o a otra con las
  mismas 4 variables).

## D35 · La invitación por día y el aviso de cita sin confirmar espera 30 min

**Por qué.** En producción la profesional aprobó una cita de hoy a las 22:00 a
las 21:39 y al cliente le llegaron dos plantillas en 20 s: `cita_apartado`
(«tu consulta con … es el …», la de `apartar`, que ganaba aunque la cita
fuera hoy) y `recordatorio_confirmacion` («…de hoy a las 22:00 sigue sin
confirmar»). La segunda la mandó el aviso de cita sin confirmar (D30): ella
acababa de activar «avisarme 2 h antes» y la cita estaba a 20 min. A ella
también le llegó, 20 s después de aprobar, «⏰ … no ha confirmado su cita…
Le mandé un recordatorio… ¿Le recuerdo…?», que se leía como si la cita no se
hubiera agendado y le ofrecía otro recordatorio que ya había salido.

**Decisión.**

1. **Plantilla de la invitación por día** (`offerTemplate`, cambia D25): cita
   de **hoy** que aún no pasa → `apartarHoy` (`confirmacion_cita`) si está
   configurada; cualquier otro día → `apartar` (`cita_apartado`). Una cita de
   hoy con solo `apartar` configurada usa `apartar` (su fecha completa
   también es correcta). Lo demás no cambia: texto libre con la ventana
   abierta, si no pendiente (D24), y el motivo «la plantilla aprobada solo
   sirve para citas de hoy» cuando solo hay `apartarHoy` y la cita es otro
   día. El modo solo asistencia (`flow.attendanceOnly`: `recordatorio` /
   `recordatorioHoy`) y el recordatorio del día anterior (`sendConfirmation`)
   no cambian.
2. **El aviso de cita sin confirmar no se encima a la invitación** (cambia
   D30). Cada vez que la invitación le llega al cliente se guarda
   `flow.offeredAt` (`PaymentStore.markOffered`, Mongo y fake): al aprobar,
   al reenviarla (`Recordar`), al salir tarde por el worker (D24) o como
   respuesta a su mensaje. Si le llegó hace **menos de 30 min**, el worker no
   hace nada con ese cobro: ni aviso a ella ni recordatorio al cliente, y no
   lo reclama (`flow.unconfirmed` queda sin escribir); lo vuelve a revisar en
   los ciclos siguientes. Si la cita llega antes de cumplirse los 30 min,
   nunca se avisa de ese cobro. Cobros de antes de D35 (sin `offeredAt`) se
   avisan como antes.
3. **Si ya contestó, no se le recuerda.** Pasados los 30 min, si el cliente
   escribió al WhatsApp del negocio después de que le llegó la invitación
   (último mensaje entrante de su teléfono, el mismo registro de la ventana
   de 24 h; sus mensajes van a su cita abierta), a ella sí se le avisa y al
   cliente no se le escribe: `client: "client_replied"`. Queda reclamado
   como cualquier aviso, así que no se reintenta.
4. **El texto no se contradice.** Si el recordatorio le llegó, el chat ya no
   ofrece «recuérdale»: «¿Liberas el espacio o la dejas así? Respóndeme
   «libera el espacio» o «déjala así».» Si no le llegó (sin canal, ya
   recordado hoy, ya contestó, sin permiso o pendiente), sigue «¿Le recuerdo,
   liberas el espacio o la dejas así?…». El push (`unconfirmedPushBody`) no
   sabe si salió el recordatorio y dice solo «¿Liberas el espacio o la dejas
   así?». «Recuérdale» escrito por ella sigue funcionando en ambos casos.

**Datos (aditivos).** `payment_charges.flow.offeredAt` (ISO; lo escribe el
worker; solo en cobros `offered` en el paso `offer`) y el valor
`client_replied` en `flow.unconfirmed.client`. Sin índice ni permiso nuevo:
el api sigue sin escribir cobros (`readOnlyPayments` bloquea `markOffered`;
la marca es de mejor esfuerzo y nunca frena la invitación).

**Recortado.** «Ya contestó» se lee por teléfono, no por cobro: si el mismo
cliente tiene dos citas abiertas, un mensaje cuenta para ambas.

## D36 · Pagar confirma la cita; «ya pagué» no cuenta como pago

**Por qué.** En producción el cliente eligió «Código QR» a las 23:28 para su
cita de hoy a las 23:40, pagó a las 23:29 y recibió «✅ Pago recibido…». A las
23:30 le llegó `recordatorio_confirmacion`: «…de hoy a las 23:40 sigue sin
confirmar. ¿Confirmas tu asistencia?». Lo mandó el recordatorio de asistencia
de D25 (`sendConfirmation`): `confirmations` toma cualquier cita pagada de las
próximas 24 h, y la cita de hoy usa `recordatorioHoy`. Su «Sí, confirmo» llevó
`pac_vengo` (de ahí «¡Perfecto, …! Te esperamos.»), no `pac_pagar` (D30).
Además, otro cobro sin pagar de la misma cita (otro plan) seguía vivo y podía
disparar el aviso de D30.

**Decisión.** «Misma cita» = mismo teléfono del cliente y mismo instante de
`appointmentAt` (se compara como instante, no como texto).

1. **Pago dentro de las 36 h antes de la cita** (`verifiedAt ≥ cita − 36 h`,
   `PAID_CONFIRMS_MS`; eran 24 h): pagar fue su confirmación. El
   recordatorio del día anterior sale 24 h antes de la cita, así que 36 h
   cubre también a quien pagó en las 12 h previas a ese recordatorio: en
   producción un cliente pagó a las 8:40 su cita del día siguiente a las
   10:00 (25 h 20 min antes) y a las 10:00 le llegó «¿Confirmas tu
   asistencia?». `sendConfirmation` no le escribe y marca el
   cobro con `PaymentStore.confirmByPayment` (`flow.reminded: true`,
   `flow.confirmed: "yes"`, sin cambiar el paso: el comprobante sigue
   saliendo). Si pagó antes, el recordatorio del día anterior sale como
   siempre (D25).
2. **Al conciliar el pago** (`reconcilePayment`, worker), los otros cobros de
   la misma cita en `draft`/`offered` sin `transactionId` ni `codiId` se
   cancelan con el mismo `store.cancel` de D24/D32 (`cancelPaidSiblings`).
   Nunca se toca un cobro pagado, enviándose o ya en CoDi. Si falla, el pago
   ya quedó.
3. **Red de seguridad en D30.** Antes de reclamar el aviso, si otro cobro de
   la misma cita está pagado o con «Sí, confirmo» / «Ahí estaré»
   (`flow.confirmed: "yes"`), no hay aviso a ella ni recordatorio al cliente;
   si está pagado, este cobro se cancela como en 2. No se reclama
   (`flow.unconfirmed` queda sin escribir). Otra cita del mismo cliente se
   avisa igual.

4. **«Ya pagué» o una imagen.** Antes, una imagen del cliente se descartaba
   en el decodificador de pacientes; si el número también era de una
   operadora (la dueña probándose como cliente), recibía «Este WhatsApp
   ahora es solo para tus pacientes…». Ahora, con cita abierta (gana el
   cliente, como en D24), una imagen, un documento o un audio llega al flujo
   como `{ kind: "media" }`. No se guarda ni el archivo, ni su id, ni el pie
   de foto. Lo mismo pasa con un texto que dice que ya pagó (`claimsPaid`:
   «ya pagué», «ya te pagué», «listo, pagado»…, por regex, sin modelo)
   cuando ese texto no responde al paso (10 dígitos en «otro celular» siguen
   su camino). Si el cobro sigue sin pagar (pasos `offer` a `waiting`, sin
   invitación pendiente ni modo solo asistencia), se le contesta «Gracias.
   En cuanto el banco confirme tu pago te aviso por aquí.» con los botones
   del paso. Sale una vez cada 10 min por cobro (`claimPaidAck`,
   `flow.paidClaimAt`). **Nunca cuenta como pago**: el cobro no cambia
   (regla de oro). Sin cobro por pagar, una imagen no tiene respuesta y el
   texto sigue como antes. Sin cita abierta, todo sigue igual (la operadora
   recibe el aviso de la app).

**Datos.** `flow.reminded` y `flow.confirmed` ya existían; `flow.paidClaimAt`
(ISO) es nuevo. `confirmByPayment` y `claimPaidAck` son escrituras del
worker: el api sigue sin escribir cobros (`readOnlyPayments` las bloquea).
Sin índice ni permiso nuevo. `PatientInput` gana `{ kind: "media" }`.

**Recortado.** Si la cita pagada se mueve y la hora nueva queda dentro de
las 24 h del pago, tampoco sale el recordatorio de asistencia.

## D37 · La cita confirmada llega al calendario; el paso del plan dice en qué va el cobro

**Por qué.** En una prueba real la profesional aprobó tres cobros de cita en
el chat de la app («Cóbrale a … la consulta de hoy a las 11:40 p.m»). El
cliente pagó el anticipo por CoDi (verificado) y confirmó. Después preguntó
«las citas las agendaste en mi calendar??» y el equipo contestó, con razón,
que en su calendario solo estaban sus dos eventos: el worker solo llamaba a
`create_event` al **mover** una cita, nunca al confirmarla. Además, en el
chat cada paso de cobro seguía diciendo «Mandado, esperando al banco · En
curso» aunque el cobro ya estaba pagado, y también en una cita que ya pasó.

**Decisión.**

1. **Cita confirmada = un evento.** Confirmada es lo mismo que en D36
   (`attendanceConfirmed`): cobro `verified` (anticipo o total, verificado
   por el banco) o `flow.confirmed: "yes"` («Sí, confirmo» / «Ahí estaré»,
   también en modo solo asistencia de `BANK_ROUTING=required`, donde el cobro
   sigue `offered`). El mantenimiento del worker
   (`syncConfirmedEvents`, en `flows.ts`) toma las citas confirmadas sin
   evento (`PaymentStore.calendarDue`: pagadas o confirmadas en los últimos
   2 días, cita desde hace 24 h, hasta 10 por ciclo) y crea **un** evento de
   1 h en el calendario conectado: «✅ Juan · Consulta (pagada)», o
   «(confirmada)» si confirmó sin pagar. Sin teléfono en el título.
2. **Una sola vez.** Antes de llamar a Google se reclama en el cobro
   (`claimCalendarEvent` → `calendar.state: "claimed"`, solo si sigue
   confirmada, sin cancelar, en esa hora y sin evento) y al terminar se
   guarda el id que devolvió `create_event` (`finishCalendarEvent` →
   `created`, `eventId`, `tag`). Pagar y luego decir «Sí, confirmo» no crea
   otro. Si otro cobro de la misma cita (D36: mismo teléfono y mismo
   instante) ya tiene evento, este queda `skipped`. Un gemelo cancelado al
   pagar nunca crea evento (no está confirmado).
3. **Nunca frena el pago ni la confirmación.** Corre aparte, en el
   mantenimiento; `settle`, el comprobante y la respuesta al cliente no lo
   esperan. Si Google falla, el cobro queda `calendar.state: "failed"` (sin
   `eventId`) y se reintenta a los 10 min, hasta 3 intentos por hora de cita.
   La línea de log solo dice el motivo (`failed`, `unreachable`,
   `unauthorized`, `disconnected`), sin nombre, teléfono ni id. Sin
   calendario conectado no se reclama ni se llama (`calendarConnected`: hay
   token, sin llamar al MCP); esas citas se agendan cuando lo conecte, si
   aún entran en la ventana.
4. **Mover reusa lo guardado.** El servidor MCP de Calendar solo nos permite
   `create_event` (ADR 0018: `update_event`/`delete_event` no están en la
   lista), así que no se puede mover ni borrar un evento. Al mover una cita
   (D17 o el cambio que pidió el cliente) se crea el evento de la hora
   nueva con el mismo reclamo (`moved: true`) y su id reemplaza al de la
   hora anterior, así la confirmación no crea un segundo. Repetir el mismo
   cambio no duplica. Se le sigue pidiendo a ella que borre el viejo.
5. **El paso del plan dice en qué va el cobro hoy.** `/v1/plans`,
   `/v1/plans/{id}` y la respuesta de aprobar agregan `chargeState` a cada
   paso `charge`/`chargeNew` ya hecho, **leído del cobro en cada
   respuesta** (`planCharges` + `chargeStateOf`; el plan guardado no
   cambia y el api sigue sin escribir cobros): `paid` «Pagado, confirmado
   por el banco», `confirmed` «Confirmó su asistencia», `attended` «Pagado ·
   ya vino» / «Ya vino», `missed`, `cancelled` «Cancelado», `expired`
   «Venció sin pagarse» y `waiting` «Mandado, esperando al banco» (o
   «…esperando que confirme» en solo asistencia). `result` sigue siendo el
   texto de cuando se ejecutó.

6. **La Agenda lo dice en el chat.** Cuando el evento queda creado
   (`created`), el worker deja un mensaje del equipo en el chat de la app
   (`calendarConfirmedText`, por el mismo `say` de D30): «📅 La Agenda: el
   pago de Juan confirmó su cita del jue 17 de dic, 10:00. Ya está en tu
   calendario.», o «Juan confirmó su cita…» si confirmó sin pagar. Una vez
   por evento, sin push (el «¡Ya cayó!» o el aviso de que confirmó ya
   sonaron). Si el evento falla, se omite o no hay calendario conectado, no
   hay mensaje. Es mejor esfuerzo: si el chat falla, el evento ya quedó y el
   mensaje no se reintenta. Al mover una cita no cambia nada: ese texto ya
   lo da el paso del plan.

**Clientes.** La app (`src/lib/plans.ts` `stepBadge`, y
`src/lib/process.ts` `stepTone`/`stepNote` que lo usan) y la web
(`src/lib/process.ts` `stepTone`/`stepNote`, `src/lib/team.ts`
`doneLabel`) escriben «Mandado, esperando al banco» para todo paso
`charge`/`chargeNew` con `state: done`, sin mirar el cobro: es texto fijo en
el cliente, no un campo cacheado. Tienen que usar `step.chargeState.label`
cuando venga, con tono «en curso» solo para `waiting` (hecho para `paid`,
`confirmed`, `attended`; apagado para `cancelled`, `expired`, `missed`), y
volver a pedir el plan (`GET /v1/plans/{id}`) al recibir `charge.updated` o
`payment.verified`, porque pagar no publica `plan.updated`. Los dos llevan
copia de `openapi.yaml` y deben actualizarla y regenerar tipos
(`pnpm api:types`).

**Datos.** `Charge.calendar` (`state`, `appointmentAt`, `at`, `attempts`,
`eventId?`, `tag?`) es nuevo y lo escribe solo el worker
(`readOnlyPayments` bloquea las tres operaciones nuevas en el api). Sin
índice ni permiso nuevo. `CalendarWriter.place` y `McpEventTool.eventId`
son opcionales.

**Recortado.** Un evento ya creado no cambia: si se creó «(confirmada)» y
luego paga, el título no pasa a «(pagada)»; si la cita se cancela, el
evento se queda (no hay `delete_event`). Si la llamada a Google se corta sin
respuesta (`unreachable`) se reintenta; si Google sí lo había creado, puede
quedar un duplicado. Citas confirmadas de hace más de 24 h, o pagadas hace
más de 2 días, no se agendan.

## D38 · El mensaje del chat dice quién del equipo lo firma

**Por qué.** La app y la web firman cada mensaje del asistente con un rol
del equipo, pero lo deciden por el texto: si empieza con «¡Ya cayó!» es El
Banco; todo lo demás, En Corto. Los mensajes que el worker manda por su
cuenta (el aviso de cita sin confirmar de D30 y el de la cita confirmada en
el calendario de D37) salían firmados por En Corto aunque son de El
Recordatorio y de La Agenda.

**Decisión.** `ChatMessage.agent` (opcional, aditivo): `encorto`, `agenda`,
`quien`, `memoria`, `banco` o `recordatorio`. Lo escribe quien manda el
mensaje, solo en mensajes del asistente:

| Mensaje | `agent` |
| --- | --- |
| «📅 La Agenda: el pago de … confirmó su cita…» (D37) | `agenda` |
| «⏰ … no ha confirmado su cita…» (D30) | `recordatorio` |
| La pregunta única de D30 y las respuestas del modelo | sin `agent` |

Se guarda en `chat_messages.agent` y sale en `GET /v1/chat`
(`chatMessageWire`). Un valor desconocido guardado no se devuelve; un
mensaje de la operadora con `agent` se rechaza al guardar.

**Clientes.** Con `agent`, la app y la web firman con ese rol; sin él, siguen
con su regla por texto. Una app que no conoce el campo lo ignora y firma En
Corto, como antes: por eso el texto de D37 sigue diciendo «La Agenda».


## D39 · Elegir horario al reagendar confirma la cita y ofrece apartarla

Un cliente que pedía cambiar su cita y elegía un horario volvía a quedar «sin
confirmar»: el cambio borraba `flow.confirmed` y, horas antes, el aviso de D30
le preguntaba otra vez si venía, justo después de decirle «¡Te esperamos!».

1. **Reagendar confirma.** Cuando la profesional aprueba el cambio que pidió el
   cliente (`store.reschedule`, paso `moving`), un cobro sin pagar (`offered`)
   queda con `flow.confirmed: "yes"`. Ya no entra en `unconfirmedDue` ni en
   `claimUnconfirmed`: no hay aviso de D30 ni recordatorio para esa cita.
   Mover la cita por cuenta de la profesional (`moveByOperator`, D17) no
   confirma nada: el cliente no eligió.
2. **La pagada no cambia.** Sigue en `paid` con `flow.reminded: false`: su
   recordatorio del día anterior (D25) sale para el horario nuevo.
3. **El aviso ofrece apartar.** «✅ Listo, tu cita quedó el … ¡Te esperamos!»
   suma, si hay un cobro por pagar (no solo asistencia), «Si gustas apartarla
   de una vez, puedes pagar … con CoDi. Si no, así queda confirmada.» con el
   botón «Apartar ahora» (mismo payload que «Confirmar y apartar»: sigue el
   flujo de anticipo/total y CoDi). Es mensaje libre, dentro de la ventana.
4. **Si no paga, no pasa nada más.** La cita queda confirmada sin pago; el
   cobro sigue `offered` y ella lo ve así en la app. No hay recordatorio
   automático de esa cita.


## D40 · Los mensajes al cliente: fecha completa y renglones cortos

Los mensajes libres al cliente (no las plantillas aprobadas por Meta, que no
cambian) eran un solo párrafo con la fecha abreviada («jue 17 de dic, 11:00»).

1. **Fecha sin abreviaturas** (`patientWhen`): «jueves 17 de diciembre a las
   11:00», en negritas. Los botones de horario siguen con la forma corta de
   `formatWhen`: WhatsApp corta el botón a 20 caracteres. Lo que lee la
   profesional (chat, planes) tampoco cambia.
2. **Un renglón por idea.** Saludo, dato y pregunta van en renglones aparte;
   el cobro CoDi dice los pasos numerados («1. Abre la app de tu banco. 2.
   Toca *Pagar*.»); el comprobante separa «*Pago recibido*» de
   «*Comprobante*».
3. No cambia qué se manda, cuándo, ni los botones: solo el texto.

## D41 · Tope de gasto de la demo por cuenta

**Por qué.** Cualquiera puede abrir una cuenta con Google y probar el equipo.
Cada mensaje al equipo llama a Claude y cada invitación o recordatorio por
plantilla de WhatsApp cuesta. Sin un tope, una sola cuenta de demo podría
gastar sin límite.

**Decisión.**

1. **Medidor por cuenta.** `accounts.demoSpendMicros` (entero, micro-dólares)
   acumula el costo **estimado** de atender a esa cuenta, con `$inc` atómico
   y sin upsert (una operadora fija no tiene cuenta y no se le crea una). Lo
   escribe solo el worker; no hay colección ni permiso nuevo (el worker ya
   tiene UPDATE en `accounts`).
   - **Modelo:** cada respuesta de la API de Claude (cada ronda del planner y
     `propose`) suma `input_tokens`, `output_tokens`,
     `cache_creation_input_tokens` y `cache_read_input_tokens` por su precio.
     Los precios son configuración (`DEMO_PRICE_*`); por omisión, los de
     Claude Sonnet 5.5 (`LLM_MODEL=claude-sonnet-5-5`): entrada $2/MTok,
     salida $10/MTok, escritura de caché de 5 min $2.50/MTok, lectura de
     caché $0.10/MTok. El alta no llama al modelo, así que no mide nada.
   - **Plantillas de WhatsApp:** cada plantilla que WhatsApp acepta por esa
     cuenta (invitación `apartar`/`apartarHoy`, recordatorios `recordatorio`,
     `recordatorioHoy` y el de pago, «¡Ya cayó!» a la profesional) suma
     `DEMO_PRICE_TEMPLATE_USD` (por omisión 0.02). El texto libre dentro de la
     ventana de 24 h no cuesta y no suma.
2. **Tope.** `DEMO_BUDGET_USD`: total de por vida por cuenta. Sin definir o
   en 0 la función está **apagada**: no se lee ni se escribe nada y nada
   cambia.
3. **Exentas.** La cuenta con `platformClabeOwner` (la de
   `PLATFORM_CLABE_OWNER_EMAILS`, D22), los `operatorId` de
   `DEMO_BUDGET_EXEMPT_OPERATORS` y las operadoras fijas (sin cuenta) nunca
   se topan.
4. **En el tope** (gasto ≥ tope):
   - el equipo **no llama al modelo** y contesta en el mismo chat (app y web)
     el texto fijo «Llegaste al límite de la demo. Escríbenos para seguir.».
     Las respuestas deterministas (aviso de citas sin confirmar, D30) siguen;
   - **no sale ninguna plantilla** de esa cuenta. Lo que tenga ventana de
     24 h abierta sale como texto libre (gratis); si no, la invitación queda
     pendiente (D24) con el motivo «llegaste al límite de la demo y ya no se
     mandan plantillas de WhatsApp (escríbenos para seguir)», y los
     recordatorios avisan `patient_unreachable` como cuando no hay canal;
   - lo que ya está en curso sigue: cobros CoDi, webhooks de pey,
     conciliación, push y SSE (incluido «¡Ya cayó!» por push; solo se omite
     su plantilla, y el aviso se cierra como entregado por la app).
5. **Cuándo se revisa.** Antes de cada llamada al modelo (también entre
   rondas del planner) y antes de cada plantilla; el costo se suma después.
   La llamada o plantilla que cruza el tope ya se hizo, así que el gasto
   puede **pasarse por una llamada** (o una plantilla). Es aceptable. Si
   leer la cuenta falla, se deja pasar (con una línea en el log): no se
   rompe el flujo por una lectura.
6. **Log.** Una sola línea al cruzar el tope: `Demo budget reached:
   operatorId=…` (solo el id opaco, sin datos personales).
7. **API.** `Me.demo` (`{ capped, spentUsd, budgetUsd }`), solo lectura y
   aditivo: falta sin tope, sin cuenta propia o con la cuenta exenta. El api
   lee `DEMO_BUDGET_USD` y `DEMO_BUDGET_EXEMPT_OPERATORS` solo para esto; el
   worker es quien topa. La app y la web no necesitan cambiar: el texto del
   tope llega como un mensaje normal del chat.

**Recortado.** Es una estimación: no cuadra al centavo con la factura de
Anthropic ni con la de Meta (precio por país y categoría). Las escrituras de
caché de 1 h se cobrarían más caro y se miden al precio de 5 min (hoy el
adaptador no usa caché de 1 h). No hay reinicio del medidor desde la app:
subir el tope o exentar la cuenta se hace por configuración, o en Mongo a
mano (`$unset: { demoSpendMicros: "" }`).


## D42 · «¡Ya cayó!» queda escrito en el chat, firmado por El Banco

«¡Ya cayó!» era solo un aviso en vivo (evento `payment.verified`: push en la
app y aviso en el panel abierto). Quien abría el chat después veía a La Agenda
decir «el pago de X confirmó su cita» (D37), pero no el pago.

1. Al reclamar el aviso de un pago verificado (`deliverPaymentNotices`), después
   de publicar `payment.verified`, el worker agrega al chat de la app
   «¡Ya cayó! {alias} pagó ${importe} y su cita quedó apartada.» con
   `agent: "banco"` (D38).
2. **Sin push**: el de `payment.verified` ya sonó. **Una vez por pago**: va
   después del evento, dentro del mismo reclamo; si escribir en el chat falla,
   no se reintenta (el aviso en vivo ya salió).
3. Solo alias e importe, como el push. Sin outbox (sin app) no se escribe.
4. Los pagos de antes de D42 no aparecen en el chat.

## Migrar teléfonos antes de encender API_V1

`scripts/migrate-phones.mjs` (D12) cambia, una sola vez, el `operatorId`
calculado sobre `521` + 10 dígitos por el calculado sobre `52` + 10 dígitos.

**Qué toca.** Junta los teléfonos `521…` de `BUSINESS_OPERATOR_PHONES` y de
`accounts.phone`, calcula el id viejo y el nuevo (el mismo hash que
`operatorDirectory`) y busca el id viejo en **todas** las colecciones, en
cualquier campo, en `_id` y en llaves compuestas. Hoy eso es:

| Colección | Dónde está el id |
| --- | --- |
| `accounts` | `_id` (la cuenta es el operatorId) |
| `app_notification_preferences` | `_id` (`<modo>:<id>`) y `operatorId` |
| `assistant_conversations` | `_id` (`[negocio, modo, "chat:<id>"]`) y `operatorId` |
| `business_auth_requests` (solicitudes, sesiones, grants) | `operatorId` |
| `web_identities`, `web_login_requests` | `operatorId` |
| `app_sessions`, `app_devices` | `operatorId` |
| `operator_chat_commands`, `chat_messages` | `operatorId` |
| `assistant_plans` | `operatorId` |
| `business_memory` | `forgottenBy` |
| `payment_patients`, `payment_charges`, `app_charge_requests` | `operatorId` (y `openKey` en pedidos de cancelación) |
| `app_events`, `oauth_requests`, `template_jobs`/`tenant_template_jobs` | `operatorId` |

Los teléfonos de pacientes, cobros, `patient_inbox` y `app_otp` ya se guardan a
10 dígitos (`normalizePhone`) y no cambian: el `_id` de `payment_patients` lleva
el teléfono, pero a 10 dígitos. `accounts.phone` se conserva tal cual (es el
número al que se escribe por WhatsApp); el reporte solo lo cuenta. Las llaves
de topes (`app_rate_limits`, `business_exchange_limits`) son HMAC efímeros con
TTL y no se migran.

**Pasos** (con el api y el worker detenidos o con `API_V1` apagada y sin
tráfico, y con un usuario de Mongo que escriba en todas las colecciones; el rol
del api no puede escribir `payment_charges`, D11):

```sh
# 0. Respaldo (Atlas: snapshot bajo demanda; local: mongodump).
mongodump --uri "$MONGO_URI" --out ./respaldo-antes-de-api-v1

# 1. Variables: las mismas del api.
export MONGO_URI='mongodb+srv://…/yacayo?replicaSet=…'
export BUSINESS_ID=… KAPSO_PHONE_NUMBER_ID=… BUSINESS_OPERATOR_PHONES=…

# 2. Dry-run (por omisión): no escribe; imprime por colección cuántos
#    documentos cambiarían, colisiones y el valor normalizado de
#    BUSINESS_OPERATOR_PHONES. Deja un reporte JSON.
pnpm migrate:phones --report ./migrate-phones-dry-run.json

# 3. Aplicar.
pnpm migrate:phones --apply --report ./migrate-phones-apply.json

# 4. Segunda corrida: debe decir «cambiarían 0» (idempotente).
pnpm migrate:phones

# 5. Poner BUSINESS_OPERATOR_PHONES en forma 52 + 10 dígitos y encender API_V1=on.
```

Opciones: `--db <nombre>` (o `MONGO_DB`) si el URI no trae base; `--report
<ruta>` para el JSON (por omisión `migrate-phones-<fecha>.json`, permisos
600). El reporte y la salida nunca traen teléfonos completos (solo los últimos
4) ni ids completos (primeros 8).

**Seguridad.**

- `--apply` exige replica set (o mongos): si cambia `_id`, inserta el documento
  nuevo y borra el viejo en una transacción por documento. Sin replica set
  aborta antes de escribir.
- Si alguna cuenta `521…` no coincide con `BUSINESS_ID`/`KAPSO_PHONE_NUMBER_ID`
  (variables equivocadas), `--apply` aborta sin escribir.
- Es idempotente: lo ya migrado ya no tiene el id viejo; correrlo otra vez no
  cambia nada.
- `BUSINESS_OPERATOR_PHONES` no se modifica: el script imprime el valor
  normalizado enmascarado (`52***1234,…`); a cada `521XXXXXXXXXX` hay que
  quitarle el `1` que sigue al `52`. Si queda el mismo número dos veces, la
  config lo rechaza y el script lo avisa.

**Colisiones.** Si un mismo teléfono ya tiene datos con el id viejo **y** con el
nuevo (por ejemplo, una cuenta `521…` y otra creada por la app ya con `52…`),
el script no toca ningún documento de ese teléfono y lo lista en `collisions`
(teléfono enmascarado, ids y documentos con el id viejo). La única estrategia
implementada es `--merge-strategy report` (la de omisión). Para resolver a mano:

1. Con el reporte, decide qué identidad se queda (normalmente la del id nuevo,
   que es la que usará la app).
2. En `accounts`, conserva una sola cuenta: si la vieja tiene perfil, banco o
   `businessId` y la nueva no, copia esos campos a la nueva y borra la vieja;
   si ambas tienen consultorio, decide con la operadora.
3. Para los demás documentos con el id viejo: los efímeros (sesiones,
   solicitudes, `web_login_requests`, conversaciones) se pueden borrar; los que
   valen (pacientes, cobros, planes, mensajes, identidades web) se pasan al id
   nuevo con `updateMany({ operatorId: <viejo> }, { $set: { operatorId: <nuevo> } })`
   después de revisar que no choquen con índices únicos.
4. Vuelve a correr el script: el teléfono debe quedar como `migrado`.

## Variables de entorno nuevas

| Variable | Dónde | Qué |
| --- | --- | --- |
| `API_V1` | api | `on` monta `/v1` (sin esto no existe). |
| `API_CORS_ORIGINS` | api | Orígenes del dashboard separados por coma. |
| `APP_OTP_SECRET` | api | Secreto del HMAC del código de preview (32+ bytes). El worker ya no la lee. |
| `APP_RATE_SECRET` | api | Secreto del HMAC de IP en los topes (16+ bytes); sin ella se usa `KAPSO_WEBHOOK_SECRET`, como `reserveExchange`. |
| `BUSINESS_OPERATOR_EMAILS` | api, worker | Opcional (D19). Correos de Google de las operadoras fijas de `BUSINESS_ID`, separados por coma (máx. 16; se comparan en minúsculas contra el correo **verificado** por Google). Debe ser igual en api y worker. |
| `PLATFORM_CLABE_SHA256` | api | Opcional (D22). SHA-256 en hex minúsculas (64) de la CLABE de la plataforma; esa CLABE solo la aceptan sus dueños. Nunca la CLABE en claro. |
| `PLATFORM_CLABE_OWNER_EMAILS` | api | Opcional (D22). Correos de Google verificados que pueden usar la CLABE reservada, separados por coma (máx. 4, minúsculas). Sin `PLATFORM_CLABE_SHA256` no hace nada; con el hash y sin correos, nadie puede usarla. |
| `TEST_LOGIN_USERS` | api | Opcional (D23). JSON con a lo más 5 usuarios de prueba `{ "email", "hash" }` (hash `scrypt$…` de `node scripts/test-login-hash.mjs`) que entran con correo y contraseña. Requiere `BUSINESS_SIGNUP=on`. |
| `EXPO_ACCESS_TOKEN` | worker | Token de Expo (push con seguridad mejorada); opcional. |
| `APP_PUSH_POLL_MS` | worker | Cada cuánto busca eventos para push (por omisión 2000). |
| `APP_EVENTS_POLL_MS` | api | Cada cuánto sondea el outbox (por omisión 1000). |
| `KAPSO_TEMPLATE_CITA_HOY` | api, worker | Opcional (D25, D26). Plantilla de invitación para citas de HOY (`confirmacion_cita`: nombre, negocio, hora). En el api solo decide `clientChannel`. |
| `KAPSO_TEMPLATE_CITA_RECORDATORIO_HOY` | worker | Opcional (D25, D30). Recordatorio de una cita de hoy sin confirmar (`recordatorio_confirmacion`: nombre, negocio, hora): la pagada sin confirmar asistencia y, desde D30, la invitación sin contestar. |
| `KAPSO_TEMPLATE_CITA` | api, worker | Ya existía en el worker (invitación `apartar`); ahora el api también la lee para `clientChannel` (D26). |
| `KAPSO_TEMPLATE_YA_CAYO` | worker | Plantilla aprobada de «¡Ya cayó!» (aviso opcional por WhatsApp, además del push). Desde D34, `pago_confirmado` con 4 variables: alias, importe, confirmados y total del día. |
| `TRUST_PROXY_HOPS` | api | Proxies de confianza delante del api (0–5; por omisión 0; **2 en producción**, CloudFront + ALB). Define la IP de los topes (D3). |
| `DEMO_BUDGET_USD` | worker, api | Opcional (D41). Tope de gasto de la demo por cuenta, total de por vida en USD (p. ej. `4`). Sin definir o `0`: apagado. El worker mide y topa; el api solo llena `Me.demo`. |
| `DEMO_BUDGET_EXEMPT_OPERATORS` | worker, api | Opcional (D41). `operatorId`s sin tope, separados por coma (máx. 50). La dueña de la CLABE de la plataforma ya está exenta sin esto. |
| `DEMO_PRICE_INPUT_MTOK_USD`, `DEMO_PRICE_OUTPUT_MTOK_USD`, `DEMO_PRICE_CACHE_WRITE_MTOK_USD`, `DEMO_PRICE_CACHE_READ_MTOK_USD` | worker | Opcionales (D41). USD por millón de tokens; por omisión los de Claude Sonnet 5.5: `2`, `10`, `2.5` y `0.1`. |
| `DEMO_PRICE_TEMPLATE_USD` | worker | Opcional (D41). USD por plantilla de WhatsApp enviada; por omisión `0.02`. |
| `BANK_REGISTRATION` | worker | `off` (omisión), `manual` o `pey`: registro de la CLABE (D13). |
| `BANK_ROUTING` | worker y api | `off` (omisión): todo a la cuenta de la plataforma. `on`: a la CLABE propia ya activa, si no a la plataforma. `required`: solo a la CLABE propia activa; sin ella no se llama a pey, el paciente solo confirma asistencia y `Me.canCharge` es false. La conciliación además exige que el pago llegue a la cuenta guardada en `Charge.bankAccountId` (la que se usó al crear el cobro). Requiere `BANK_REGISTRATION` ≠ `off`. |

Con `API_V1` apagada (o sin definir) el api y el worker no leen ninguna de estas
variables (salvo `TRUST_PROXY_HOPS`, `BANK_*`, `PLATFORM_CLABE_*`, `DEMO_*`
y las plantillas `KAPSO_TEMPLATE_CITA*` en el worker). **Ojo:** desde D16 la
operadora ya no trabaja por WhatsApp, así que con `API_V1` apagada no tiene
ninguna vía: ni `/v1`, ni avisos por push/SSE (sin outbox), ni panel. Solo le
llegaría «¡Ya cayó!» por plantilla, si está configurada. `API_V1=on` es
obligatoria en cualquier despliegue con operadoras.

## Costuras en el código

- Dominio puro: `packages/domain/src/app/` (sesión, OTP, dispositivo, evento,
  mensaje de chat).
- Puertos: `AppSessionStore`, `OtpStore`, `DeviceStore`/`PushSender`,
  `EventOutbox`, `ChatHistoryStore` en `packages/application/src/ports/`, con
  fakes en memoria en `src/testing/memory.ts`.
- HTTP: `apps/api/src/http/v1/`. Un archivo por recurso en `routes/`, cada uno con
  su tipo `XDeps` (`deps.v1.<recurso>`) y sus operaciones; `registry.ts` las
  junta; `router.ts` autentica y da forma a los errores. `compose/index.ts`
  arma todas las `deps.v1` para `main.ts`.
  `contract.test.ts` falla si el spec y el registro no coinciden.
