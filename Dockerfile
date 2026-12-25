# The API and the CLI, in one image, built from the same source.
#
# Two stages, and the split is not for size: the build stage is the only place that
# needs a compiler toolchain and the dev dependencies, and the runtime stage is the
# only place that runs. What ships is the pruned install plus the compiled output.
#
# `better-sqlite3` is a native module. The runtime image is glibc so its published
# prebuild is used; the build stage still installs `python3 make g++` because a
# prebuild that is missing for a new Node ABI fails at install time, and a build
# that needs a toolchain to recover should not require editing this file.

FROM node:22.23.0-bookworm-slim AS build
WORKDIR /app
RUN corepack enable

# Manifests first, so a source-only change does not re-run the install.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/core/package.json packages/core/
COPY apps/api/package.json apps/api/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/

RUN apt-get update \
  && apt-get install --no-install-recommends --yes python3 make g++ \
  && rm -rf /var/lib/apt/lists/* \
  && pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

# The dev dependencies go in the build stage, where pnpm already is: the runtime
# stage then needs no package manager and no network.
RUN pnpm prune --prod

FROM node:22.23.0-bookworm-slim AS runtime

# Non-root, and the only writable place is the data directory. The image runs as
# `node` (uid 1000, the one the base image creates) so a `docker run` cannot write
# to the filesystem outside `/data` — which is also why the SQLite file lives there.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    MSA_DATA_DIR=/data

WORKDIR /app
COPY --from=build --chown=node:node /app ./
RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 3000

# The health of the process is the health of what it serves. `start-period` covers
# the migration the entrypoint runs before the server binds; `node -e` is used
# instead of curl or wget because Node is the one thing this image is guaranteed to
# have, and a healthcheck that needs a package the image does not carry reports a
# sick container forever.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"

# Migrate, then serve. The API is a reader: without the tables it answers 500s for
# every route, and a container that starts without them looks healthy for exactly as
# long as nobody asks it anything. `db migrate` is idempotent, so a restart pays for
# one no-op transaction.
CMD ["sh", "-c", "node apps/cli/dist/index.js db migrate && exec node apps/api/dist/index.js"]
