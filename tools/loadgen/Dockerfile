FROM node:24.21.0-slim
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY tools/loadgen/package.json tools/loadgen/
COPY packages/pow/package.json packages/pow/
RUN pnpm install --frozen-lockfile --prod --filter "@szechuan/loadgen..."
COPY packages/pow packages/pow
COPY tools/loadgen tools/loadgen
WORKDIR /app/tools/loadgen
USER node
