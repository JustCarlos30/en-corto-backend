# En Corto · backend

El servidor de En Corto: la API que usan la app y la web, el worker que ejecuta lo que la profesional aprueba y el núcleo compartido (dominio, casos de uso y adaptadores). Es uno de los cinco repos de En Corto; el producto completo, los diagramas de arquitectura y el estado del proyecto están en el repo padre: [JustCarlos30/en-corto](https://github.com/JustCarlos30/en-corto) (`README`, `AGENTS.md` y `docs/`).

## Qué es En Corto

Un equipo de agentes para profesionales independientes en México (terapeutas, dentistas, nutriólogas…). La profesional chatea con su equipo desde la app o la web; el equipo lleva su agenda, recuerda, y propone citas, cobros con CoDi, recordatorios y mensajes. Nada que toque a un paciente o a un cobro se ejecuta sin su «sí». Sus pacientes no instalan nada: reciben todo por WhatsApp y pagan con CoDi. Cuando el banco confirma el pago, a ella le llega «¡Ya cayó!».

## Qué hace este repo

Es el cerebro y la caja fuerte del sistema. La profesional nunca lo ve, pero todo lo que ve en la app o en la web sale de aquí:

- **Recibe** lo que ella escribe en el chat y se lo pasa al modelo, que **solo propone** (pasos «Por aprobar»).
- **Ejecuta** únicamente lo que ella aprobó: crear el cobro con CoDi, mandar el recordatorio o el mensaje al paciente por WhatsApp, registrar la cita en su calendario.
- **Verifica** cada pago: un pago solo cuenta con el webhook firmado del proveedor (pey) y una consulta al proveedor que diga `PAID` con el mismo id, monto y tipo. Solo entonces avisa «¡Ya cayó!» (push y eventos en vivo).
- **Deja entrar con Google**: es el único acceso de la profesional (D19 en [`docs/api/DECISIONS.md`](docs/api/DECISIONS.md)).
- **Guarda** todo en MongoDB (Atlas), incluido lo que ella aprobó recordar.

```mermaid
flowchart LR
  app["App móvil<br/>(en-corto-mobile)"] -->|"API v1"| api
  web["Web de la profesional<br/>(en-corto-dashboard)"] -->|"API v1"| api
  subgraph backend["este repo"]
    api["apps/api<br/>servidor HTTP"]
    worker["apps/worker<br/>ejecuta lo aprobado"]
  end
  api <-->|"se hablan solo por Mongo"| mongo[("MongoDB Atlas")]
  worker <--> mongo
  pey["pey<br/>cobros CoDi"] -->|"webhook firmado"| api
  kapso["Kapso<br/>WhatsApp del paciente"] -->|"webhook"| api
  worker -->|"cobros y consultas"| pey
  worker -->|"mensajes al paciente"| kapso
  worker -->|"propone pasos"| llm["Claude<br/>(modelo)"]
  worker -->|"avisos"| expo["Expo Push"]
  api -->|"entrar con Google"| google["Google"]
  infra["en-corto-infra<br/>(despliegue en AWS)"] -.->|"corre las imágenes"| backend
```

El api y el worker solo se hablan a través de Mongo, así que siempre salen juntos y con la misma versión del núcleo. El dashboard y la app móvil consumen la API; no importan código de aquí.

## Para correrlo

Requiere Node 22 y pnpm 9 (ver `.node-version` y `packageManager`).

```sh
pnpm install
pnpm setup:tools   # instala gitleaks en .tools/bin (lo usa el hook pre-commit)
pnpm check         # lint + typecheck + build + pruebas
```

| Comando | Qué hace |
| --- | --- |
| `pnpm lint` · `pnpm typecheck` · `pnpm build` · `pnpm test` | Cada paso de `check` por separado (Turborepo). |
| `pnpm format` | Formatea con Biome. |
| `pnpm oauth:keys` | Genera el par de llaves para sellar los tokens OAuth. |
| `pnpm test-login:hash` | Pide una contraseña (sin mostrarla) e imprime el hash `scrypt$…` para `TEST_LOGIN_USERS` (D23). También lee de stdin. |
| `pnpm migrate:phones` | Migración de teléfonos canónicos (D12); va antes de encender `API_V1`. |
| `pnpm secrets:scan` | Corre gitleaks sobre el repo. |
| `pnpm --filter @encorto/api start` · `pnpm --filter @encorto/worker start` | Arrancan api y worker ya compilados (`pnpm build` antes) con las variables de abajo. |

**Pruebas con Mongo real.** Las suites del adaptador de Mongo se saltan sin una base de pruebas. Para correrlas con un Mongo local (por ejemplo `mongo:7.0`):

```sh
MONGO_AUTH_TEST_URI=mongodb://127.0.0.1:27017/cybops_auth \
  pnpm --filter @encorto/adapter-mongo exec vitest run
```

Algunas suites `*.live` y la migración de teléfonos leen `MONGO_TEST_URI` en lugar de esa variable (deuda anotada en [`docs/deuda.md`](docs/deuda.md)). El CI (`cybops.yml`) corre tres suites contra un Mongo real.

## Mapa de carpetas

| Ruta | Qué hay |
| --- | --- |
| `apps/api` | Servidor HTTP: `/v1` (app y web), webhooks de Kapso y de pey, login con Google, `/health`. |
| `apps/worker` | Loop sobre Mongo: cobros, asistente (Claude), chat de la app, push, eventos y flujo de cita del paciente por WhatsApp (con palomitas azules y «escribiendo…» al contestar, D28, avisos del cobro CoDi que vence, D29, y aviso de citas sin confirmar, D30). |
| `packages/domain` | Tipos y reglas puras (cobros, dinero, plantillas, coincidencia de pago). |
| `packages/application` | Casos de uso y puertos; la lógica vive aquí, una sola vez. Incluye [`AGENTS.md`](packages/application/AGENTS.md), la especificación del asistente (una prueba la compara con el código). |
| `packages/config` | Lectura y validación de variables de entorno. |
| `packages/adapters/*` | `cipher`, `google`, `kapso`, `mongo`, `pey` (compartidos) · `llm`, `mcp`, `expo` (worker). |
| `docs/api/openapi.yaml` | Contrato de la API v1; el dashboard y la app móvil llevan una copia. |
| `docs/api/DECISIONS.md` | Por qué la API es como es (D1–D26). |
| `docs/deuda.md` | Deprecados y deuda conocida. |
| `scripts/` | Utilidades (llaves OAuth, migración de teléfonos, gitleaks) y `scripts/aws/` (publicar imágenes). |

## Configuración

Solo nombres; los valores viven en el gestor de secretos del despliegue, nunca en el repo.

| Variable | Para qué |
| --- | --- |
| `MONGO_URI` | Conexión a MongoDB (api y worker). |
| `API_V1` | `on` monta `/v1`. Obligatoria en cualquier despliegue con profesionales: sin `/v1` no tienen por dónde entrar. |
| `API_PORT`, `API_CORS_ORIGINS`, `TRUST_PROXY_HOPS` | Puerto, orígenes permitidos de la web y proxies de confianza delante del api (2 en producción: CloudFront y el balanceador). |
| `BUSINESS_ID`, `BUSINESS_PUBLIC_ORIGIN`, `BUSINESS_SIGNUP`, `BUSINESS_OPERATOR_EMAILS` | Consultorio fijo, origen público (HTTPS en live), alta de cuentas nuevas y correos de Google de las cuentas fijas. |
| `OAUTH_GOOGLE_CLIENT_ID`, `OAUTH_GOOGLE_CLIENT_SECRET`, `OAUTH_TOKEN_PRIVATE_KEY`, `OAUTH_TOKEN_PUBLIC_KEY` | Entrar con Google y sellado de tokens. |
| `PAYMENTS_ENABLED`, `PEY_API_KEY`, `PEY_API_KEY_ID`, `PEY_WEBHOOK_SECRET`, `PEY_BANK_ACCOUNT_ID`, `PAYMENT_RECEIVER_*`, `BANK_REGISTRATION`, `BANK_ROUTING` | Cobros con CoDi (pey), firma del webhook y registro de la CLABE. |
| `KAPSO_API_KEY`, `KAPSO_WEBHOOK_SECRET`, `KAPSO_PHONE_NUMBER_ID`, `KAPSO_TEMPLATE_*`, `PATIENT_FLOW` | WhatsApp del paciente: llave, firma del webhook, número, plantillas aprobadas y flujo de cita. |
| `LLM_API_KEY`, `LLM_MODEL` | Modelo que propone los pasos. |
| `EXPO_ACCESS_TOKEN`, `APP_PUSH_POLL_MS`, `APP_EVENTS_POLL_MS` | Push y eventos en vivo. |
| `APP_OTP_SECRET`, `APP_RATE_SECRET`, `AUTH_EXCHANGE_PER_*` | Secretos y topes de la sesión de la app. `APP_OTP_SECRET` solo lo lee el api, para el código de acceso del modo de pruebas (preview). |
| `TEMPLATE_TEST_MODE`, `TEMPLATE_TEST_TOKEN`, `KAPSO_TEST_TO` | Modo de pruebas (`preview` por omisión) de las plantillas. |

La lista completa y su ámbito (api, worker o ambos) están en `packages/config/src` y en «Variables de entorno nuevas» de [`docs/api/DECISIONS.md`](docs/api/DECISIONS.md).

## Qué pasa al mergear a `main`

`release.yml` (ignora los cambios que solo tocan `.md`):

1. Construye las imágenes de api y worker y las sube a ECR (environment `release-images`, credenciales temporales por OIDC).
2. Avisa a [en-corto-infra](https://github.com/JustCarlos30/en-corto-infra) con un `repository_dispatch` `images-published` que lleva los digests; infra aplica `runtime` con aprobación. Necesita el secreto `INFRA_DISPATCH_TOKEN`; sin él, el job deja en el log el JSON para correr el release de infra a mano.

Antes de mergear, el PR pasa `pr.yml` (lint, typecheck, build, pruebas, commitlint), `promotion.yml` (prefijo de rama) y `cybops.yml` (gitleaks, CodeQL, Trivy y pruebas contra Mongo real).

## Estado y documentación

- Decisiones de la API v1: [`docs/api/DECISIONS.md`](docs/api/DECISIONS.md) · contrato: [`docs/api/openapi.yaml`](docs/api/openapi.yaml) · deuda y deprecados: [`docs/deuda.md`](docs/deuda.md).
- Para agentes de código y quien se suma al repo: [`AGENTS.md`](AGENTS.md).
- Todavía no se ha verificado un pago real con pey de punta a punta: la cobertura de pagos es de pruebas y simulaciones.
- Las sesiones por cookie, `/conectar`, el envío del código por WhatsApp y el CEP por WhatsApp ya están retirados (#30). Hoy no hay forma de adjuntar un CEP; ver [`docs/deuda.md`](docs/deuda.md).
