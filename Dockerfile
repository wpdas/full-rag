FROM node:22-bookworm-slim AS base
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY admin ./admin
COPY src ./src
# Also builds the panel into dist/admin-panel, which the final image serves at /admin.
RUN pnpm build

FROM base AS production-deps
RUN pnpm install --frozen-lockfile --prod

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# The keys file lives here. The folder must exist and belong to `node` before the switch:
# the rag_keys volume takes the ownership of it, or the volume would belong to root.
RUN mkdir /app/data && chown node:node /app/data
USER node
EXPOSE 3333
CMD ["node", "dist/server.js"]
