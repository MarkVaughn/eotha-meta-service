FROM node:24-slim

WORKDIR /app

# Install openssl for the Prisma schema engine, the native binary `prisma migrate deploy` runs
RUN apt-get update -y && apt-get install -y openssl && rm -rf /var/lib/apt/lists/*

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml prisma.config.js ./
COPY prisma ./prisma/

RUN pnpm install --frozen-lockfile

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

COPY scripts ./scripts/
COPY src ./src/
COPY keys ./keys/

# Local builds without a private key generate a throwaway pair. Release images are built with
# GENERATE_KEYS=0 so no private key is baked into a layer: the deployment mounts keys/ (or sets KEYS_DIR)
# with private.pem and public.pem, and the pilots' login key stays the same across releases.
ARG GENERATE_KEYS=1
RUN if [ "$GENERATE_KEYS" = "1" ] && [ ! -f keys/private.pem ]; then pnpm run keys:generate; fi

# Set after install/build so devDependencies (prisma CLI) are available above;
# keeps /auth/dev-login (development only) disabled at runtime.
ENV NODE_ENV=production

EXPOSE 3000

CMD ["pnpm", "start"]
