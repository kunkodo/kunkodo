# The team Workstream Coordinator's image (team-coordinator 0002). Its context
# is the repository's root; README.md, beside this file, says how to run it:
#
#   docker build --file apps/workstream-coordinator/Dockerfile --tag kunkodo-coordinator .
#
# `e2e/Deployment.test.ts` follows these instructions without Docker. Node is
# the version in `.node-version`, in both stages.

FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /src
# pnpm at the version in package.json's `packageManager`.
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages packages
COPY apps/workstream-coordinator apps/workstream-coordinator
RUN --mount=type=cache,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile --filter "@kunkodo/workstream-coordinator..."
RUN pnpm --filter @kunkodo/workstream-coordinator build

FROM node:24.24.0-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
# The bundle has every dependency in it, so there is nothing to install here.
COPY --from=build /src/apps/workstream-coordinator/package.json /src/apps/workstream-coordinator/LICENSE ./
COPY --from=build /src/apps/workstream-coordinator/dist dist
# A new volume takes the folder's owner and mode.
RUN install --directory --owner=node --group=node --mode=0700 /data
VOLUME /data
USER node
ENV KUNKODO_DATA_DIR=/data KUNKODO_COORDINATOR_LISTEN_HOST=0.0.0.0
EXPOSE 7430
# The page that says it runs is the one that needs no proof.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.KUNKODO_COORDINATOR_PORT || 7430)).then(({ ok }) => process.exit(ok ? 0 : 1))"]
CMD ["node", "dist/main.js"]
