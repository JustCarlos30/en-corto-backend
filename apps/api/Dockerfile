FROM node:20-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter @yacayo/api build

FROM node:20-alpine
WORKDIR /app
COPY --from=build /repo/apps/api/dist ./dist
CMD ["node", "dist/index.js"]
