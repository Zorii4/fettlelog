FROM node:24.22.2-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
RUN pnpm install --frozen-lockfile
COPY apps/api apps/api
COPY packages/contracts packages/contracts
RUN pnpm --filter @fettlelog/contracts build && pnpm --filter @fettlelog/api build

FROM node:24.22.2-bookworm-slim
ENV NODE_ENV=production
ENV API_HOST=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules /app/node_modules
COPY --from=build --chown=node:node /app/apps/api /app/apps/api
COPY --from=build --chown=node:node /app/packages/contracts /app/packages/contracts
USER node
CMD ["node", "apps/api/dist/main.js"]
