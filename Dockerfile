# syntax=docker/dockerfile:1

# ---- build ---------------------------------------------------------------
# Node 22 (package.json engines: >=22). The build toolchain is only needed to
# compile better-sqlite3's native binding.
FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Build, then drop dev dependencies so the runtime image carries production only.
RUN npm run build \
 && npm prune --omit=dev

# ---- runtime -------------------------------------------------------------
# Lean runtime: production node_modules, ffmpeg (image downscale, HEIC, video
# fast-start) and a headless Chromium (the Pinterest routes drive a real browser).
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    APP_STORAGE_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/next.config.mjs ./next.config.mjs

# Chromium for Pinterest search/import. Installed into a shared path and made
# readable by the non-root user below.
RUN npx playwright install --with-deps chromium \
 && chown -R node:node /ms-playwright

# Persistent storage lives here (app.db, uploads/, outputs/). Declaring the path
# with the right owner lets a fresh named volume inherit that ownership.
RUN mkdir -p /data && chown -R node:node /data
VOLUME ["/data"]

USER node
EXPOSE 3000
# next start, bound to all interfaces inside the container. The app's own gate
# decides what is served based on the Host header and VC_ACCESS_CODE.
CMD ["npm", "start", "--", "-H", "0.0.0.0", "-p", "3000"]
