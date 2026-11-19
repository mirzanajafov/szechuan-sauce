FROM node:24.21.0-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/pow/package.json packages/pow/
RUN pnpm install --frozen-lockfile --filter "@szechuan/web..."
COPY packages/contracts packages/contracts
COPY packages/pow packages/pow
COPY apps/web apps/web
COPY bench/results bench/results
RUN pnpm --filter @szechuan/web build

FROM node:24.21.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static apps/web/.next/static
COPY --from=build /app/apps/web/gate apps/web/gate
USER node
CMD ["node", "apps/web/gate/main.ts"]
