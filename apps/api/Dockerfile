FROM node:24.21.0-slim AS deps
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/db/package.json packages/db/
RUN pnpm install --frozen-lockfile --filter @szechuan/api --filter @szechuan/db

FROM deps AS migrate
COPY packages/db packages/db
WORKDIR /app/packages/db
CMD ["pnpm", "migrate"]

FROM deps AS build
COPY apps/api apps/api
RUN pnpm --filter @szechuan/api build \
  && pnpm --config.inject-workspace-packages=true --filter @szechuan/api deploy --prod /out

FROM node:24.21.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
USER node
CMD ["node", "dist/main.js"]
