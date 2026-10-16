FROM oven/bun:1.3.9-alpine

RUN apk add --no-cache ca-certificates gzip openssh-client rsync tar

WORKDIR /app/control

COPY control/package.json control/bun.lock ./
RUN bun install --frozen-lockfile --production

COPY control/ /app/control/
COPY host/ /app/host/
COPY tools/ /app/tools/

RUN chown -R bun:bun /app \
	&& mkdir -p /data /secrets \
	&& chown bun:bun /data /secrets

ENV CONTROL_ROOT=/app \
	CONTROL_DB_PATH=/data/control.sqlite \
	CONTROL_SECRETS_DIR=/secrets \
	CONTROL_HOST=0.0.0.0 \
	CONTROL_PORT=8080 \
	CONTROL_LOG_LEVEL=info \
	CONTROL_TRUST_PROXY=true

USER bun

EXPOSE 8080

ENTRYPOINT ["bun", "run", "start"]
