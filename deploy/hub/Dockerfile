FROM oven/bun:1.3.13

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src ./src

RUN mkdir -p /data/runtime /data/secrets /models \
  && chown -R bun:bun /app /data /models

USER bun

ENV CAM_HUB_HOST=0.0.0.0 \
    CAM_HUB_PORT=8787 \
    CAM_HUB_DATA_ROOT=/data \
    CAM_RUNTIME_ROOT=/data/runtime \
    CAM_MODEL_CACHE_ROOT=/models \
    CAM_SECRET_DIR=/data/secrets

EXPOSE 8787

CMD ["bun", "src/hub/main.ts"]
