FROM node:24.21.0-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/db/package.json packages/db/
RUN pnpm install --frozen-lockfile --filter @szechuan/api --filter @szechuan/db
COPY apps/api apps/api
COPY packages/db packages/db
RUN pnpm --filter @szechuan/api build \
  && pnpm --config.inject-workspace-packages=true --filter @szechuan/api deploy --prod /out

FROM build AS migrate
WORKDIR /app/packages/db
CMD ["pnpm", "migrate"]

FROM node:24.21.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
USER node
CMD ["node", "dist/main.js"]
