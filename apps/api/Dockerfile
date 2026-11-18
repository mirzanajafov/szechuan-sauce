FROM node:24.21.0-slim AS base
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./

FROM base AS migrate
RUN apt-get update && apt-get install -y --no-install-recommends libssl3 && rm -rf /var/lib/apt/lists/*
COPY packages/db/package.json packages/db/
RUN pnpm install --frozen-lockfile --prod --filter @szechuan/db
COPY packages/db packages/db
WORKDIR /app/packages/db
USER node
CMD ["node_modules/.bin/prisma", "migrate", "deploy"]

FROM base AS build
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
RUN pnpm install --frozen-lockfile --filter @szechuan/api --filter @szechuan/contracts
COPY packages/contracts packages/contracts
COPY apps/api apps/api
RUN pnpm --filter @szechuan/api build \
  && pnpm --config.inject-workspace-packages=true --filter @szechuan/api deploy --prod /out

FROM build AS mutants-build
RUN pnpm --filter @szechuan/api exec tsc -p tsconfig.mutants.json \
  && pnpm --config.inject-workspace-packages=true --filter @szechuan/api deploy --prod /out-mutants \
  && testing=$(realpath apps/api/node_modules/@nestjs/testing) \
  && cp -rL "$testing" /out-mutants/node_modules/@nestjs/testing \
  && cp -rL "$testing/../../tslib" /out-mutants/node_modules/tslib \
  && rm -rf /out-mutants/dist \
  && mv apps/api/dist-mutants /out-mutants/dist-mutants

FROM node:24.21.0-slim AS mutants
ENV NODE_ENV=production
WORKDIR /app
COPY --from=mutants-build /out-mutants /app
USER node
CMD ["node", "dist-mutants/test/mutants/serve.js"]

FROM node:24.21.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
USER node
CMD ["node", "dist/main.js"]
