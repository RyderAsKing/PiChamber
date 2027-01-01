# syntax=docker/dockerfile:1
# oven/bun 1.4.2 multi-architecture image index. Keep the digest pinned so
# amd64 and arm64 builds resolve reproducibly from the same release.
FROM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS base
WORKDIR /app

FROM base AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY bun-patches ./bun-patches
COPY packages/ui/package.json ./packages/ui/
COPY packages/web/package.json ./packages/web/
COPY packages/electron/package.json ./packages/electron/
COPY packages/mobile/package.json ./packages/mobile/
COPY packages/vscode/package.json ./packages/vscode/
RUN bun install --frozen-lockfile --ignore-scripts

FROM deps AS builder
WORKDIR /app
COPY . .
RUN bun run build:web
# Passkeys load this bundle instead of the installed dependency (issue #290).
RUN test -f packages/web/server/vendor/simplewebauthn-server.js

FROM oven/bun:1.4.2@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895 AS runtime
WORKDIR /home/pichamber

RUN apt-get update && apt-get install -y --no-install-recommends \
  bash \
  ca-certificates \
  git \
  less \
  libatomic1 \
  openssh-client \
  python3 \
  && rm -rf /var/lib/apt/lists/*

# Replace the base image's 'bun' user (UID 1000) with 'pichamber'
# so mounted volumes with 1000:1000 ownership work correctly.
RUN userdel bun \
  && groupadd -g 1000 pichamber \
  && useradd -u 1000 -g 1000 -m -s /bin/bash pichamber \
  && chown -R pichamber:pichamber /home/pichamber

RUN mkdir -p /home/pichamber/.local /home/pichamber/.config /home/pichamber/.ssh \
  /home/pichamber/.pi/agent /home/pichamber/workspaces \
  && chown -R pichamber:pichamber /home/pichamber

LABEL org.opencontainers.image.source="https://github.com/RyderAsKing/PiChamber" \
  org.opencontainers.image.title="PiChamber" \
  org.opencontainers.image.description="PiChamber server"

# cloudflared 2026.3.0 multi-architecture image index. Keep the digest pinned
# so amd64 and arm64 builds resolve reproducibly from the same release.
COPY --from=cloudflare/cloudflared:2026.3.0@sha256:6b599ca3e974349ead3286d178da61d291961182ec3fe9c505e1dd02c8ac31b0 /usr/local/bin/cloudflared /usr/local/bin/cloudflared

# Node.js and npm from the Node 26 LTS image: Pi runs npm to install, update,
# and remove packages. Copied rather than taken from apt, whose npm pulls in
# hundreds of packages; node needs libatomic1 from the apt list above. Keep the
# multi-architecture index digest pinned.
COPY --from=node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 /usr/local/bin/node /usr/local/bin/node
COPY --from=node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && node --version && npm --version

ENV NODE_ENV=production \
  PICHAMBER_DEPLOYMENT_KIND=docker \
  NPM_CONFIG_UPDATE_NOTIFIER=false

COPY scripts/docker-entrypoint.sh /home/pichamber/pichamber-entrypoint.sh

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/web/node_modules ./packages/web/node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/packages/web/package.json ./packages/web/package.json
COPY --from=builder /app/packages/web/bin ./packages/web/bin
COPY --from=builder /app/packages/web/server ./packages/web/server
# Bundled plugins and the built-in featured list for Browse.
COPY --from=builder /app/packages/web/plugins ./packages/web/plugins
COPY --from=builder /app/packages/web/dist ./packages/web/dist

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:3000/health').then((response) => { if (!response.ok) process.exit(1) }).catch(() => process.exit(1))"]

ENTRYPOINT ["sh", "/home/pichamber/pichamber-entrypoint.sh"]
