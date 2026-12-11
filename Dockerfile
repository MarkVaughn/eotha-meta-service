# Pinned by digest (the multi-platform index of node:24-slim), so a rebuild of a tag uses the same base. Move the
# digest forward to pick up base image security fixes.
FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base

WORKDIR /app

# Install openssl for the Prisma schema engine, the native binary `prisma migrate deploy` runs
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

# pnpm stays in the image for `pnpm exec prisma migrate deploy`. Corepack downloads it here, to a directory every user
# can read, so the unprivileged runtime user needs no network. pnpm must not "repair" node_modules before a command:
# a production-only install is intended, and the runtime user cannot write there.
ENV COREPACK_HOME=/usr/local/share/corepack \
    pnpm_config_verify_deps_before_run=false
RUN corepack enable
COPY package.json ./
RUN corepack install && pnpm --version && chmod -R a+rX "$COREPACK_HOME"

# Production dependencies only. The package store and anything else the install leaves behind stay in this stage.
FROM base AS build

COPY pnpm-lock.yaml pnpm-workspace.yaml prisma.config.js ./
COPY prisma ./prisma/

RUN pnpm install --frozen-lockfile --prod

RUN pnpm run build

# Fail the build if the image could not start or migrate, so such an image is never published. Since Prisma 7 the
# client has no native query engine: `prisma generate` writes the client and its PostgreSQL query compiler
# (WebAssembly, the same on every platform) into each @prisma/client copy, and queries run through @prisma/adapter-pg.
# `prisma migrate deploy` still runs the native schema engine for this platform (linux-arm64-openssl-3.0.x on arm64),
# which the @prisma/engines install script downloads without failing the install when it cannot.
RUN set -e; \
    case "$(uname -m)" in \
      aarch64) engine=linux-arm64-openssl-3.0.x ;; \
      x86_64) engine=debian-openssl-3.0.x ;; \
      *) echo "unsupported architecture $(uname -m)"; exit 1 ;; \
    esac; \
    client_dirs="$(find node_modules/.pnpm -type d -path '*/@prisma+client@*/node_modules/.prisma/client')"; \
    [ -n "$client_dirs" ] || { echo "Generated Prisma client is missing"; exit 1; }; \
    for dir in $client_dirs; do \
      for file in default.js index.js schema.prisma; do [ -f "$dir/$file" ] \
        || { echo "Generated Prisma client file $file is missing from $dir"; ls "$dir"; exit 1; }; done; \
      ls "$dir" | grep -q '^query_compiler_.*_bg\.wasm$' \
        || { echo "Prisma query compiler is missing from $dir"; ls "$dir"; exit 1; }; \
    done; \
    engines_dirs="$(find node_modules/.pnpm -type d -path '*/@prisma+engines@*/node_modules/@prisma/engines')"; \
    [ -n "$engines_dirs" ] || { echo "@prisma/engines is missing"; exit 1; }; \
    for dir in $engines_dirs; do [ -f "$dir/schema-engine-${engine}" ] \
      || { echo "Prisma schema engine ${engine} is missing from $dir"; ls "$dir"; exit 1; }; done; \
    node --input-type=module -e "import { PrismaClient } from '@prisma/client'; import { PrismaPg } from '@prisma/adapter-pg'; \
      new PrismaClient({ adapter: new PrismaPg({ connectionString: 'postgresql://localhost:5432/build_check' }) });"

FROM base

# Application files belong to root, so the service cannot rewrite its own code.
COPY --from=build /app ./
COPY scripts ./scripts/
COPY src ./src/
COPY docker ./docker/
COPY keys ./keys/
# Readable by the runtime user even when the build checkout was made under a strict umask.
RUN chmod -R a+rX package.json pnpm-lock.yaml pnpm-workspace.yaml prisma.config.js prisma scripts src docker

# Local builds without a private key generate a throwaway pair. Release images are built with
# GENERATE_KEYS=0 so no private key is baked into a layer: the deployment mounts keys/ (or sets KEYS_DIR)
# with private.pem and public.pem, and the pilots' login key stays the same across releases.
ARG GENERATE_KEYS=1
RUN if [ "$GENERATE_KEYS" = "1" ] && [ ! -f keys/private.pem ]; then node scripts/generate-keys.js; fi

# Keeps /auth/dev-login (development only) disabled at runtime.
ENV NODE_ENV=production

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT || 3000}/health`).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# There is no USER line on purpose: the entrypoint starts as root only to copy mounted keys the `node` user cannot read
# (Kubernetes Secrets), then runs the command as `node`. A container started as another user skips straight to it.
ENTRYPOINT ["/bin/sh", "/app/docker/entrypoint.sh"]

# node itself, not `pnpm start`, so it receives SIGTERM and shuts down cleanly.
CMD ["node", "src/app.js"]
