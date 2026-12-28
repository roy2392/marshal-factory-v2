FROM oven/bun:1.4.5 AS bun
FROM node:24-trixie-slim
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV NEXT_TELEMETRY_DISABLED=1 PATH="/opt/sdk/bin:$PATH"
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN apt-get update && apt-get install -y --no-install-recommends python3-venv ca-certificates git \
    && rm -rf /var/lib/apt/lists/* && python3 -m venv /opt/sdk \
    && pip install --no-cache-dir azure-containerapps-sandbox==1.0.0b3 azure-identity==1.27.1
WORKDIR /srv
COPY . .
RUN rm -f azure/replay.py apps/workflows/src/dev/azure-replay.ts
ARG BUN_CONFIG_REGISTRY=https://registry.npmjs.org
RUN bun install --frozen-lockfile && bun run build:web && chown -R node:node apps/web/.next
USER node
CMD ["bun","run","start:web"]
