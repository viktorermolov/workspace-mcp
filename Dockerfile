# syntax=docker/dockerfile:1
# Workspace MCP: a single small image for amd64 and arm64 (Raspberry Pi 4/5 with a 64-bit OS).

FROM node:26-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
# The optional build secret `extra_ca` adds a CA certificate for builds behind a TLS-inspecting proxy.
# Bounded shell retries (3) absorb registry.npmjs.org idle timeouts (EIDLETIMEOUT). Keep npm's own
# fetch retries short so a hard-down registry fails after the 3rd attempt inside the CI image budget
# instead of stacking under a 5-minute fetch-timeout until the job cancels.
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm config set fetch-retries 2 && \
    npm config set fetch-retry-mintimeout 10000 && \
    npm config set fetch-retry-maxtimeout 30000 && \
    npm config set fetch-timeout 60000 && \
    for attempt in 1 2 3; do \
      npm ci --no-audit --no-fund && break; \
      if [ "$attempt" -eq 3 ]; then \
        echo "npm ci failed after 3 attempts" >&2; \
        exit 1; \
      fi; \
      delay="$( [ "$attempt" -eq 1 ] && echo 10 || echo 30 )"; \
      echo "npm ci failed (attempt ${attempt}); retrying in ${delay}s..." >&2; \
      sleep "$delay"; \
    done
COPY ui ./ui
RUN npm run build:ui

FROM node:26-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm config set fetch-retries 2 && \
    npm config set fetch-retry-mintimeout 10000 && \
    npm config set fetch-retry-maxtimeout 30000 && \
    npm config set fetch-timeout 60000 && \
    for attempt in 1 2 3; do \
      npm ci --omit=dev --no-audit --no-fund && break; \
      if [ "$attempt" -eq 3 ]; then \
        echo "npm ci failed after 3 attempts" >&2; \
        exit 1; \
      fi; \
      delay="$( [ "$attempt" -eq 1 ] && echo 10 || echo 30 )"; \
      echo "npm ci failed (attempt ${attempt}); retrying in ${delay}s..." >&2; \
      sleep "$delay"; \
    done && npm cache clean --force

FROM node:26-bookworm-slim
LABEL org.opencontainers.image.title="workspace-mcp" \
      org.opencontainers.image.description="Self-hosted portable workspace for AI agents, served as a remote MCP server." \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.source="https://github.com/viktorermolov/workspace-mcp"
LABEL io.modelcontextprotocol.server.name="io.github.viktorermolov/workspace-mcp"
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data \
    UI_DIR=/app/dist/ui
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY --from=build /src/dist/ui ./dist/ui
COPY bin/cli /usr/local/bin/cli
RUN mkdir -p /data && chown node:node /data && chmod 0755 /usr/local/bin/cli
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
STOPSIGNAL SIGTERM
CMD ["node", "src/main.ts"]
