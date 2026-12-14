# Optional image; deploy/pool.Dockerfile keeps the original Node default.
FROM golang:1.26.4-bookworm AS go-build
WORKDIR /src/go-engine
COPY go-engine/go.mod go-engine/go.sum ./
RUN go mod download
COPY go-engine/ ./
RUN CGO_ENABLED=0 GOMAXPROCS=2 go build -p 2 -trimpath -ldflags="-s -w" -o /out/dombrowser-go ./cmd/stage

FROM node:22-bookworm-slim AS assets
WORKDIR /app
COPY engine/package.json engine/package-lock.json ./engine/
COPY adapters/scramjet/package.json adapters/scramjet/package-lock.json ./adapters/scramjet/
RUN cd /app/engine && npm ci --omit=dev --no-audit --no-fund && cd /app/adapters/scramjet && npm ci --omit=dev --no-audit --no-fund
COPY engine/ ./engine/
COPY adapters/scramjet/ ./adapters/scramjet/
COPY go-engine/build-assets.mjs ./go-engine/build-assets.mjs
RUN node go-engine/build-assets.mjs /out/go-assets

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation fonts-noto-color-emoji dumb-init util-linux && rm -rf /var/lib/apt/lists/*
# --no-install-recommends omits the Chromium sandbox helper.
RUN apt-get update && apt-get install -y --no-install-recommends chromium-sandbox && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=assets --chown=node:node /app/engine/ ./engine/
COPY --from=assets --chown=node:node /app/adapters/scramjet/ ./adapters/scramjet/
COPY --chown=node:node pool/ ./pool/
COPY --from=assets --chown=node:node /out/go-assets/ ./go-assets/
COPY --from=go-build /out/dombrowser-go /usr/local/bin/dombrowser-go
RUN install -d -o node -g node -m 700 /home/node/profiles
ENV CHROME_BIN=/usr/bin/chromium
USER node
ENTRYPOINT ["dumb-init","--"]
CMD ["dombrowser-go","--listen=127.0.0.1:37863","--chrome=/usr/bin/chromium","--fixture=/app/engine/fixture.html","--next=/app/engine/next.html","--rrweb=/app/engine/node_modules/rrweb/dist/rrweb.umd.min.cjs","--canonical-assets=/app/go-assets","--public-web"]
