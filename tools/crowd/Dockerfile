FROM node:24.21.0-slim AS base
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./

FROM base AS contracts
COPY packages/contracts/package.json packages/contracts/
RUN pnpm install --frozen-lockfile --filter @szechuan/contracts
COPY packages/contracts packages/contracts
RUN pnpm --filter @szechuan/contracts build

FROM base
COPY tools/crowd/package.json tools/crowd/
COPY tools/loadgen/package.json tools/loadgen/
COPY packages/invariants/package.json packages/invariants/
COPY packages/db/package.json packages/db/
COPY packages/pow/package.json packages/pow/
COPY packages/contracts/package.json packages/contracts/
RUN pnpm install --frozen-lockfile --prod --filter "@szechuan/crowd..."
COPY packages/pow packages/pow
COPY packages/db packages/db
COPY packages/invariants packages/invariants
COPY --from=contracts /app/packages/contracts/dist packages/contracts/dist
COPY tools/loadgen tools/loadgen
COPY tools/crowd tools/crowd
WORKDIR /app/tools/crowd
USER node
CMD ["node", "src/main.ts"]
