FROM oven/bun:1.3.13

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src ./src

RUN mkdir -p /data /models /config /run/secrets \
  && chown -R bun:bun /app /data /models

USER bun

ENV CAM_RUNTIME_ROOT=/data \
    CAM_MODEL_CACHE_ROOT=/models \
    CAM_SECRET_DIR=/run/secrets \
    CAM_SERVER_CONFIG=/config/server.json

EXPOSE 8787

CMD ["bun", "src/server/main.ts"]
