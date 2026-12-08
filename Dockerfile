ARG NODE_IMAGE=node:24-slim

FROM ${NODE_IMAGE} AS builder

ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund --registry=${NPM_REGISTRY}

COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS runtime

ARG NPM_REGISTRY=https://registry.npmjs.org
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --registry=${NPM_REGISTRY}

COPY --from=builder /app/dist ./dist

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8788 \
    DATA_DIR=/app/data

EXPOSE 8788

CMD ["node", "--enable-source-maps", "dist/index.js"]
