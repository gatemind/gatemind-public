# Gatemind application image (Story 1.8). DEV/INTERNAL ONLY until the ADR 0003 gates pass
# (dependency license scan and BullMQ compatibility test): do not publish or distribute it.
#
# One image, two commands:
#   node server.mjs    the application (default)
#   node migrate.mjs   the migration job, run by the Compose profile before the application
#
# Build from the workspace root:  docker build -t gatemind-dev/app:local .

# Pinned by digest so a build never silently changes base image (SEC-081). Update the digest on
# purpose, together with a re-run of the checks.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c

# Stage 1: bundle the two entrypoints. The only build tool needed is esbuild, at the exact version
# pinned in package.json, so the image build does not download the whole development tree (Nx,
# Vitest, ESLint). The code that runs comes from stage 2, which installs from package-lock.json.
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json ./
RUN npm install --no-save --no-package-lock --ignore-scripts --no-audit --no-fund \
    "esbuild@$(node -p "require('./package.json').devDependencies.esbuild")"
COPY tsconfig.base.json ./
COPY apps ./apps
COPY libs ./libs
COPY tools/bundle ./tools/bundle
RUN node tools/bundle/bundle.mjs

# Stage 2: production dependencies only, with their exact versions from package-lock.json.
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Stage 3: the runtime image. No compiler, no source, no development dependencies.
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /src/dist/bundle ./
# The `node` user ships with the base image (uid 1000). Nothing here needs root.
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
