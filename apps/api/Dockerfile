FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS deps
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /repo
COPY pnpm-lock.yaml ./
RUN pnpm fetch --frozen-lockfile --ignore-scripts

FROM deps AS build
COPY . .
RUN pnpm install --offline --frozen-lockfile --ignore-scripts
RUN pnpm --filter @encorto/api... build
RUN npm_config_ignore_scripts=true pnpm --filter @encorto/api deploy --prod /out

FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc AS runtime
RUN apk add --no-cache libstdc++ ca-certificates && addgroup -g 1000 node && adduser -D -H -u 1000 -G node node
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=deps /usr/local/LICENSE /usr/local/share/licenses/node/LICENSE
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/ ./
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
