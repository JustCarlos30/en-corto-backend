# AGENTS.md · en-corto-backend

Guía para agentes de código y para quien se suma al repo. El producto, los diagramas de arquitectura y el estado general están en el repo padre: [JustCarlos30/en-corto](https://github.com/JustCarlos30/en-corto) (`README`, `AGENTS.md`, `docs/`). Aquí solo está lo que pasa dentro de este repo.

## Qué es este repo

El servidor de En Corto: `apps/api` (HTTP: `/v1` para la app y la web, webhooks de pey y Kapso, login con Google), `apps/worker` (ejecuta lo que la profesional aprobó) y el núcleo compartido en `packages/*`. Monorepo TypeScript (pnpm + Turborepo, Node 22). Api y worker solo se hablan a través de Mongo y salen siempre juntos.

**En Corto** es un equipo de agentes para profesionales independientes en México (terapeutas, dentistas, nutriólogas…). La profesional chatea con su equipo desde la app o la web; el equipo propone citas, cobros con CoDi, recordatorios y mensajes, y nada se ejecuta sin su «sí». Sus pacientes no instalan nada: reciben todo por WhatsApp y pagan con CoDi. Cuando el banco confirma el pago, a ella le llega «¡Ya cayó!».

## Regla de oro

El modelo o un formulario **propone** → la profesional **aprueba** → el worker **ejecuta** → el servidor **verifica**. Un pago solo cuenta con el webhook firmado del proveedor (pey) **y** una consulta al proveedor que diga `PAID` con id, monto y tipo iguales. **El api nunca escribe cobros.**

## Invariantes de este repo (y qué los hace cumplir)

| Invariante | Dónde vive y qué la comprueba |
| --- | --- |
| El api no escribe `payment_charges`: los cobros se leen por `readOnlyPayments` y cancelar deja un pedido en `app_charge_requests` que ejecuta el worker (D11). | `apps/api/src/http/v1/compose/plans.ts` (`readOnlyPayments`), `resources.ts`; prueba «el store de cobros del api es de solo lectura» en `apps/api/src/http/v1/routes/plans-charges.test.ts`. El rol de Atlas del api sin INSERT/UPDATE en `payment_charges` lo comprueba `atlas.tftest.hcl` en en-corto-infra. |
| Un pago solo cuenta con webhook firmado + consulta a pey con `PAID`, mismo id, monto, `MXN`, `CODI` y tipo. Una captura o un «ya pagué» nunca cuenta. | `packages/domain/src/payments/match.ts` (`paymentMatches`), `packages/application/src/use-cases/reconcile-payment.ts`, `apps/api/src/payment-webhook.ts`; pruebas en `packages/application/src/payments.test.ts` y `apps/api/src/payment-webhook.test.ts`. |
| Nada que mueva dinero o le escriba a un paciente se ejecuta sin un plan aprobado. `POST /v1/plans` solo propone; sus pasos pasan por `parseOperation` y una lista permitida. | `packages/application/src/use-cases/app-plans.ts`, `plan-from-message.ts`; pruebas `app-plans.test.ts`, `payments.test.ts` (revocación y envío incierto) y `apps/api/src/http/v1/routes/plans-charges.test.ts`. |
| Los pasos del asistente documentados en `packages/application/AGENTS.md` son los del código; las herramientas del asistente no escriben. | `packages/application/src/agents-md.test.ts` falla si el texto y `assistant-skills.ts` dejan de coincidir. |
| Cada operación de `docs/api/openapi.yaml` tiene handler y cada handler está en el contrato. | `apps/api/src/http/v1/contract.test.ts`. |
| El `businessId` sale del registro de profesionales, nunca de lo que mande el cliente; cada store se abre con `mongo.forBusiness(...)`. | `docs/api/DECISIONS.md` (intro) y `apps/api/src/http/v1/compose/`. |
| Mensajes al paciente: consentimiento, BAJA y ventana de 24 h se revisan en el servidor y otra vez en el worker. Todo lo que sale por iniciativa del consultorio decide plantilla → ventana → no se manda (D20). | `patient-channel.ts`, `patient-message.ts`, `patient-flow.ts`; pruebas `patient-channel.test.ts`, `patient-flow.test.ts`, `payments.test.ts`. |
| La identidad de la profesional es el `sub` de Google, nunca el correo. Solo los usuarios de prueba de `TEST_LOGIN_USERS` entran con contraseña (hash scrypt, nunca en claro) y con una cuenta propia que nunca es la de Google ni una operadora fija. | D19 y D23 en `docs/api/DECISIONS.md`; `packages/application/src/use-cases/web-login.ts`, `test-login.ts`. |

## Dónde mirar primero

| Si la tarea es… | Empieza en |
| --- | --- |
| Un endpoint de `/v1` | `docs/api/openapi.yaml` (contrato) → `apps/api/src/http/v1/routes/` y `compose/` → caso de uso en `packages/application/src/use-cases/`. |
| Cómo cuenta un pago | `packages/domain/src/payments/match.ts`, `reconcile-payment.ts`, `apps/api/src/payment-webhook.ts`. |
| El asistente (herramientas, persona, pasos) | `packages/application/AGENTS.md` y `use-cases/assistant-skills.ts`; el adaptador del modelo en `packages/adapters/llm`. |
| Algo que ejecuta el worker (cobros, push, mensajes) | `apps/worker/src/` y `apps/worker/src/payments/`. |
| Persistencia o permisos de colecciones | `packages/adapters/mongo/src/` (índices, `forBusiness`) y, para los roles de Atlas, `aws/atlas/users.tf` en en-corto-infra. |
| Una variable de entorno | `packages/config/src/` y «Variables de entorno nuevas» en `docs/api/DECISIONS.md`. |
| Por qué algo es así, o qué sigue vivo y por qué | `docs/api/DECISIONS.md` (D1–D42) y `docs/deuda.md`. |

## Comandos

```sh
pnpm install
pnpm setup:tools   # gitleaks en .tools/bin; sin él el hook pre-commit falla
pnpm check         # lint + typecheck + build + pruebas (lo mismo que corre pr.yml)
pnpm lint | pnpm typecheck | pnpm build | pnpm test
pnpm format        # Biome
pnpm --filter @encorto/adapter-mongo exec vitest run   # con MONGO_AUTH_TEST_URI definida
```

Las pruebas del adaptador de Mongo **se saltan en silencio** sin `MONGO_AUTH_TEST_URI` (y algunas `*.live` leen `MONGO_TEST_URI`); `pr.yml` no las corre, `cybops.yml` corre tres. Si tocas Mongo, córrelas tú contra un Mongo local.

## Cómo se trabaja

- Nunca se commitea a `main`. Todo entra por PR desde una rama `feature|fix|chore|docs|refactor|test|ci|perf|build|hotfix/…` (`promotion.yml` rechaza cualquier otro prefijo; dependabot usa `dependabot/…`).
- Commits convencionales en español con el asunto en minúsculas (`feat: …`, `fix(pagos): …`). commitlint **rechaza** cualquier trailer `Co-Authored-By`, tanto en el hook local como en el CI; no lo agregues.
- Repo público: sin secretos, teléfonos, correos ni datos reales, ni siquiera en pruebas o ejemplos. Gitleaks corre en el hook y en el CI.
- Antes de abrir el PR: `pnpm check`.

## Vocabulario

Dilo como lo ve la profesional: «Por aprobar» (no «Planes»), «equipo» (no «asistente»), «¡Ya cayó!», «Van X de N», «Sin cobros todavía». El equipo: En Corto (la nube), La Agenda, El Recordatorio, Memoria, Quién es quién y El Banco (no es IA: solo cuenta lo que el banco confirma). En el código y la API siguen existiendo nombres internos (`plans`, `operator`, `assistant`); no los renombres sin acordarlo, porque son parte del contrato.

## Lo retirado: no se reintroduce

- El código por WhatsApp como forma de entrar (en `main` sigue existiendo solo en preview, para el E2E del repo padre; en live responde 410).
- El flujo de la profesional por WhatsApp (comandos, asistente, «Entrar», alta por WhatsApp): WhatsApp es solo para el paciente (D16).
- El panel viejo (`/panel`) y las sesiones por cookie.

Las sesiones por cookie, `/conectar`, el envío del código por WhatsApp y el CEP por WhatsApp ya se borraron (#30). No se reintroducen.

## Trampas conocidas

- **Release al mergear.** Un merge a `main` que toque algo más que `.md` publica imágenes de api y worker y dispara el despliegue de `runtime` en en-corto-infra (con aprobación). Un cambio de docs no dispara nada.
- **`openapi.yaml` es contrato de otros repos.** Dashboard y mobile llevan una copia (`openapi/openapi.yaml`) y generan sus tipos con `pnpm api:types`. Si cambias `docs/api/openapi.yaml`, avisa y abre el PR de actualización en ambos; `contract.test.ts` solo te cubre dentro de este repo.
- **`API_V1`.** Sin `API_V1=on` no hay `/v1` ni outbox ni push. Quitarla es una decisión con requisitos (ver `docs/deuda.md`).
- **Pruebas y reloj.** No dependas de la hora real: las pruebas existentes fijan la fecha (constantes tipo `NOW`) y el dominio recibe la hora como argumento. Una prueba que usa `Date.now()` sin controlar rompe cuando cambia el día o la zona horaria.
- **Api y worker deben coincidir** en variables compartidas (por ejemplo `BUSINESS_OPERATOR_EMAILS`, `PEY_BANK_ACCOUNT_ID`, `PEY_API_KEY_ID`); si difieren, fallan en silencio.
- **Roles de Atlas.** Una colección nueva necesita permisos en `aws/atlas/users.tf` (en-corto-infra), si no, `/v1` responde 503 `unavailable` al arrancar.
- **Documentación de deuda.** Si quitas algo deprecado, actualiza `docs/deuda.md` en el mismo PR.
- **`packages/application/AGENTS.md`** es la especificación del asistente, no esta guía; una prueba la compara con el código.
