FROM node:22-bookworm-slim AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/

RUN npm ci

COPY shared ./shared
COPY server ./server
COPY web ./web

RUN npm run build \
  && test -f shared/dist/types.js \
  && test -f server/dist/index.js \
  && test -f web/dist/index.html \
  && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime

ARG TARGETARCH
ARG GO2RTC_VERSION=v1.9.9

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ffmpeg \
    v4l-utils \
    uhubctl \
    usbutils \
    alsa-utils \
    curl \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
  case "${TARGETARCH}" in \
    amd64|arm64) ;; \
    *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
  esac; \
  curl -fsSL "https://github.com/AlexxIT/go2rtc/releases/download/${GO2RTC_VERSION}/go2rtc_linux_${TARGETARCH}" -o /usr/local/bin/go2rtc \
  && chmod +x /usr/local/bin/go2rtc

WORKDIR /app

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/shared/package.json ./shared/package.json
COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/server/package.json ./server/package.json
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

RUN mkdir -p /data

ENV NODE_ENV=production \
    PORT=8080 \
    WEBRTC_PORT=8555 \
    GO2RTC_PORT=1984 \
    DATA_DIR=/data \
    GO2RTC_PATH=/usr/local/bin/go2rtc \
    ALLOW_USB_POWER_CYCLE=false

EXPOSE 8080/tcp 8555/tcp 8555/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-8080}/api/health" || exit 1

CMD ["node", "server/dist/index.js"]
