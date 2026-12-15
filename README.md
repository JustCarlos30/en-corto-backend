# En Corto · backend

API y worker de En Corto, más el núcleo compartido (dominio, casos de uso y adaptadores). Parte del monorepo [en-corto](https://github.com/JustCarlos30/en-corto) (submodule `backend/`).

```
apps/api        servidor HTTP: /v1 (app y dashboard), webhooks de Kapso y pey, login con Google (código de canje, D19), regreso de OAuth del calendario, /health
apps/worker     loop sobre Mongo: cobros, asistente (Claude), chat de la app, push, eventos, flujo de cita del paciente por WhatsApp
packages/
  domain        tipos y reglas puras (cobros, dinero, plantillas)
  application   casos de uso y puertos; la lógica vive aquí, una sola vez
  config        lectura de variables de entorno
  adapters/*    cipher, google, kapso, mongo, pey (compartidos) · llm, mcp, cep (worker)
```

api y worker solo se hablan a través de Mongo, así que siempre salen juntos y con la misma versión del núcleo. El dashboard y la app móvil consumen la API; no importan código de aquí.

La profesional trabaja solo en la app y el dashboard (`/v1`); el WhatsApp del consultorio es para pacientes (ver D16). Por eso **`API_V1=on` es obligatoria** en cualquier despliegue con operadoras: sin `/v1` no tienen por dónde entrar.

```sh
pnpm install && pnpm setup:tools
pnpm check       # lint + typecheck + build + tests
pnpm oauth:keys  # par de llaves para sellar tokens OAuth
```

## Release

Al mergear a `main`, `release.yml` construye y sube api y worker a ECR (environment `release-images`) y dispara `images-published` en [en-corto-infra](https://github.com/JustCarlos30/en-corto-infra), que aplica `runtime` con aprobación. Requiere el secreto `INFRA_DISPATCH_TOKEN` (token fine-grained con *Contents: read & write* sobre en-corto-infra); sin él, el job deja en el log el JSON para correr el release de infra a mano.

Decisiones de la API v1: [docs/api/DECISIONS.md](docs/api/DECISIONS.md). Deprecados y deuda: [docs/deuda.md](docs/deuda.md).

Documentación: [en-corto/docs](https://github.com/JustCarlos30/en-corto/tree/main/docs).
