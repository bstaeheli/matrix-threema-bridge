FROM node:20-alpine AS build

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

WORKDIR /workspace

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/bridge/package.json apps/bridge/tsconfig.json ./apps/bridge/

RUN pnpm install --frozen-lockfile --filter @matrix-threema-bridge/bridge...

COPY apps/bridge/src ./apps/bridge/src

RUN pnpm --filter @matrix-threema-bridge/bridge build \
 && pnpm deploy --filter @matrix-threema-bridge/bridge --prod /out

FROM node:20-alpine AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV BRIDGE_CONFIG=/config/bridge.yaml

RUN addgroup -S bridge && adduser -S -G bridge bridge

COPY --from=build /out/dist ./dist
COPY --from=build /out/node_modules ./node_modules

RUN printf '{"type":"module"}\n' > package.json \
 && chown -R bridge:bridge /app

USER bridge

EXPOSE 9000

CMD ["node", "dist/main.js"]
