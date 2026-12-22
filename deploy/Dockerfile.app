# syntax=docker/dockerfile:1
# Aplikasi Node Solva selain server: worker dan storefront (blueprint §13.3, kontrak R1a
# `08` §5). Satu Dockerfile, aplikasi dipilih dengan build arg:
#   APP_DIR=worker      APP_ENTRY=dist/main.js
#   APP_DIR=storefront  APP_ENTRY=dist-server/server/main.js
#
# Sama seperti Dockerfile.server: build image dilakukan di CI, bukan di droplet 1 GB.

ARG NODE_VERSION=20

FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /repo
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    CI=true
RUN corepack enable

# Manifest seluruh workspace dulu (lockfile memuat semua importer), sumber belakangan.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY apps/storefront/package.json apps/storefront/
COPY packages/config/package.json packages/config/
COPY packages/db/package.json packages/db/
COPY packages/domain/package.json packages/domain/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile

FROM deps AS build
WORKDIR /repo
ARG APP_DIR
ARG APP_ENTRY
COPY . .
RUN test -n "${APP_DIR}" && test -n "${APP_ENTRY}" \
 || { echo "GAGAL: build arg APP_DIR dan APP_ENTRY wajib." >&2; exit 1; }
# Build aplikasi itu beserta paket workspace yang dibutuhkannya (urut dependensi).
RUN pnpm turbo run build --filter="@solva/${APP_DIR}..."
RUN test -f "apps/${APP_DIR}/${APP_ENTRY}" \
 || { echo "GAGAL: apps/${APP_DIR}/${APP_ENTRY} tidak ada setelah build." >&2; exit 1; }

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
WORKDIR /app
ARG APP_DIR
ARG APP_ENTRY
ENV NODE_ENV=production \
    APP_DIR=${APP_DIR} \
    APP_ENTRY=${APP_ENTRY}

RUN groupadd --system --gid 1001 solva \
 && useradd --system --uid 1001 --gid solva --home /app solva

COPY --from=build --chown=solva:solva /repo/node_modules ./node_modules
COPY --from=build --chown=solva:solva /repo/package.json ./package.json
COPY --from=build --chown=solva:solva /repo/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=build --chown=solva:solva /repo/apps ./apps
COPY --from=build --chown=solva:solva /repo/packages ./packages

USER solva
WORKDIR /app/apps/${APP_DIR}
CMD ["sh", "-c", "exec node \"${APP_ENTRY}\""]
