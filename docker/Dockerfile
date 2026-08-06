# syntax=docker/dockerfile:1
#
# Multi-stage build for btcbot.
#
# Stage 1 compiles wheels; stage 2 copies only the installed packages. The
# runtime image therefore carries no compilers and no build caches, which
# keeps it small and removes a large amount of attack surface from a container
# that holds API keys.

# --- build stage --------------------------------------------------------
FROM python:3.12-slim-bookworm AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /build

# Build tools are needed for any package without a manylinux wheel.
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential \
    && rm -rf /var/lib/apt/lists/*

# Dependencies first, so a source-only change does not invalidate this layer.
COPY requirements.txt ./
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --upgrade pip setuptools wheel \
    && /opt/venv/bin/pip install -r requirements.txt

COPY pyproject.toml README.md ./
COPY src ./src
RUN /opt/venv/bin/pip install --no-deps .

# --- runtime stage ------------------------------------------------------
FROM python:3.12-slim-bookworm AS runtime

ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    TZ=UTC

# curl is kept only for the container healthcheck.
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/*

# Run as an unprivileged user: a trading bot should never be root.
RUN useradd --create-home --shell /usr/sbin/nologin --uid 10001 btcbot

COPY --from=builder /opt/venv /opt/venv

WORKDIR /app
RUN mkdir -p /app/data /app/logs && chown -R btcbot:btcbot /app

USER btcbot

# The dashboard binds to 127.0.0.1 by default, which is unreachable from
# outside the container. docker-compose.yml sets DASHBOARD_HOST=0.0.0.0 and
# publishes the port to the host loopback only.
EXPOSE 8000

HEALTHCHECK --interval=60s --timeout=10s --start-period=90s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8000/api/health || exit 1

# Paper mode by default. Live trading must be an explicit, deliberate override.
CMD ["btcbot", "run", "--mode", "paper"]
