FROM node:26-alpine AS base
# pnpm 12 ships as a native binary that corepack cannot launch, so install it
# directly. Keep in step with "packageManager" in package.json.
RUN npm install -g pnpm@12.10.1

FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --shamefully-hoist && \
    node -p "require('./node_modules/prisma/package.json').version" > /prisma-version

FROM base AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN pnpm exec prisma generate && pnpm build

# sharp 0.35 links its native binding against libvips from a *separate*
# @img/sharp-libvips-* package and loads that .so via dlopen at runtime. Because
# the load is dynamic (not a static require), Next.js output-file tracing omits
# it from the standalone bundle, so the production image crashes on boot with
# "libvips-cpp.so...: No such file or directory". Dereference sharp and its @img
# platform packages (which are pnpm symlinks into the virtual store) into a
# self-contained tree so the .so ships alongside the .node it is linked against.
RUN mkdir -p /sharp-runtime/node_modules && \
    cp -RL node_modules/sharp /sharp-runtime/node_modules/sharp && \
    cp -RL node_modules/@img /sharp-runtime/node_modules/@img

# Isolated prisma CLI install with all transitive dependencies.
# Pinned to the EXACT version the lockfile resolved for the generated client
# (written by the deps stage), not package.json's range: with the range, a
# Prisma publish inside it changed what a build of the same commit installed,
# and a CLI/client mismatch breaks `migrate deploy` / `db push` at runtime.
FROM base AS prisma-cli
WORKDIR /opt/prisma
COPY --from=deps /prisma-version /tmp/prisma-version
RUN PRISMA_VERSION="$(cat /tmp/prisma-version)" && \
    echo "Pinning prisma CLI to ${PRISMA_VERSION}" && \
    npm init -y > /dev/null 2>&1 && \
    npm install --no-package-lock --no-fund --no-audit "prisma@${PRISMA_VERSION}"
# The entrypoint runs only `migrate deploy` and `db push`. The CLI also ships
# Prisma Studio, the embedded Postgres behind `prisma dev`, the query compilers
# `generate` uses, drivers for other databases, and ESM/source/type copies of
# libraries it loads as CommonJS; none of that is read on any path the
# entrypoint takes. The CLI still loads @prisma/studio-core/dist/data,
# @prisma/dev, effect, fast-check and remeda at startup, so those stay.
# Running it afterwards fails the build when a Prisma release starts needing a
# removed package at startup; the e2e job boots this image and migrates with it.
RUN cd node_modules && \
    rm -rf @prisma/studio-core/dist/ui @prisma/studio-core/dist/metafile-*.json \
      @electric-sql @prisma/streams-local @prisma/dev/dist/runtime-assets \
      @prisma/query-plan-executor @prisma/get-platform \
      react react-dom scheduler elkjs @visx @types @radix-ui csstype d3-* \
      lodash ajv mysql2 postgres find-my-way iconv-lite fast-uri \
      robust-predicates sql-escaper aws-ssl-profiles undici-types giget \
      confbox better-result ret long \
      effect/src effect/dist/esm effect/dist/dts \
      fast-check/lib/esm fast-check/lib/types \
      prisma/build/query_compiler_* prisma/build/schema_engine_bg.wasm \
      prisma/build/studio.js prisma/build/studio.css && \
    node prisma/build/index.js --version

# The runtime starts from the plain Node image, not `base`: nothing here installs
# anything, so pnpm stays in the build stages. Keep the tag in step with `base`.
FROM node:26-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME="0.0.0.0"

# su-exec for dropping privileges to the configured UID/GID at runtime.
# The entrypoint and the app only ever run `node`, so the package managers the
# Node image bundles (npm, corepack, yarn) go: they are megabytes of code that
# never runs here and that image scanners report on.
RUN apk add --no-cache su-exec curl && \
    rm -rf /usr/local/lib/node_modules /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Copy app files owned by node:node (UID 1000:GID 1000).
# All files are world-readable (default Docker COPY permissions: 755/644),
# so any UID/GID can read them without needing a runtime chown.
COPY --chown=node:node --from=builder /app/public ./public
COPY --chown=node:node --from=builder /app/.next/standalone ./
COPY --chown=node:node --from=builder /app/.next/static ./.next/static
COPY --chown=node:node --from=builder /app/prisma ./prisma
COPY --chown=node:node --from=builder /app/prisma.config.ts ./prisma.config.ts
COPY --chown=node:node --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --chown=node:node --from=builder /app/node_modules/pg ./node_modules/pg
COPY --chown=node:node --from=builder /app/node_modules/sharp ./node_modules/sharp
COPY --chown=node:node --from=builder /app/node_modules/@img ./node_modules/@img
# sharp 0.35 dlopens libvips-cpp.so from a *separate* @img/sharp-libvips-*
# package that sits next to the native binding and is resolved via the binding's
# RPATH ($ORIGIN/../../sharp-libvips-*/lib). Because that load is dynamic,
# Next.js output tracing drops it and the standalone image crashed on boot with
# "libvips-cpp.so...: No such file or directory". The app loads sharp from the
# traced pnpm-store copy, so drop the real (dereferenced) libvips package next
# to EVERY sharp native binding in the image — version/arch-agnostic.
COPY --from=builder /sharp-runtime/node_modules/@img /tmp/img-real
RUN set -eu; \
    find node_modules -type f -name 'sharp-*.node' | while read -r nodefile; do \
      imgdir=$(cd "$(dirname "$nodefile")/../.." && pwd); \
      for libvips in /tmp/img-real/sharp-libvips-*; do \
        [ -d "$libvips" ] || continue; \
        rm -rf "$imgdir/$(basename "$libvips")"; \
        cp -R "$libvips" "$imgdir/"; \
      done; \
    done; \
    rm -rf /tmp/img-real
COPY --from=prisma-cli /opt/prisma /opt/prisma
COPY --chown=node:node --from=builder /app/docker-entrypoint.sh ./docker-entrypoint.sh

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -f http://localhost:3000/api/health || exit 1

EXPOSE 3000
CMD ["sh", "docker-entrypoint.sh"]
