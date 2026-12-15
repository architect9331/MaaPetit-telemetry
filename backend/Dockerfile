# --- Frontend build stage ---
FROM node:22-alpine AS frontend-build

WORKDIR /frontend

RUN corepack enable && corepack prepare pnpm@10 --activate

COPY frontend/package.json frontend/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY frontend ./
RUN pnpm run build

# --- Backend runtime stage ---
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PATH="/app/.venv/bin:$PATH" \
    MP_HOST=0.0.0.0 \
    MP_PORT=19426 \
    MP_STATIC_DIR=/app/static

WORKDIR /app

RUN pip install --no-cache-dir uv

# Unprivileged runtime user. Only the persistent data volume mount point needs
# to be writable; the app tree, the venv, and ./static stay read-only.
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin maapetit \
    && mkdir -p /var/lib/maapetit-telemetry \
    && chown maapetit:maapetit /var/lib/maapetit-telemetry

COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --python 3.12 --no-dev

COPY backend/alembic.ini ./
COPY backend/alembic ./alembic
COPY backend/app ./app
COPY backend/scripts ./scripts
COPY --from=frontend-build /frontend/dist ./static

USER maapetit:maapetit

EXPOSE 19426

# `uv run` is intentionally avoided: it would re-resolve the environment (and
# write to a cache dir) at container start, which fails for the non-root user.
# Migrations run inline for single-container `docker run`; docker-compose sets
# MP_RUN_MIGRATIONS=0 and runs them from the one-shot `migrate` service instead.
#
# `--proxy-headers` lets uvicorn rewrite the request scheme/client from
# X-Forwarded-Proto / X-Forwarded-For, so the CSRF same-origin check and the
# public-origin scheme see `https` behind a TLS-terminating reverse proxy instead
# of the container-local `http`. Trusted proxy addresses stay at uvicorn's
# safe default (loopback); set FORWARDED_ALLOW_IPS to the proxy's address when it
# reaches the container over the Docker network.
CMD ["sh", "-c", "set -e; if [ \"${MP_RUN_MIGRATIONS:-1}\" = \"1\" ]; then alembic upgrade head; fi; exec uvicorn app.main:app --proxy-headers --host \"${MP_HOST:-0.0.0.0}\" --port \"${MP_PORT:-19426}\""]
