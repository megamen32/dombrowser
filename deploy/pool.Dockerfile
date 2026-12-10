FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation fonts-noto-color-emoji dumb-init util-linux && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --chown=node:node engine/ ./engine/
COPY --chown=node:node adapters/scramjet/ ./adapters/scramjet/
COPY --chown=node:node pool/ ./pool/
RUN cd /app/engine && npm ci --omit=dev --no-audit --no-fund && cd /app/adapters/scramjet && npm ci --omit=dev --no-audit --no-fund && install -d -o node -g node -m 700 /home/node/profiles
ENV CHROME_BIN=/usr/bin/chromium
USER node
ENTRYPOINT ["dumb-init","--"]
CMD ["node","engine/server.mjs"]
