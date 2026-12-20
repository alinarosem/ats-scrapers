# syntax=docker/dockerfile:1
#
# Build from the repository root (Coolify: base directory "/", Dockerfile
# "/service/Dockerfile"):
#
#   docker build -f service/Dockerfile -t ats-scrapers-api .
#
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PORT=3000

WORKDIR /app

# Coolify's container health probe runs curl inside the container against
# /health; python:slim ships neither curl nor wget.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*

# Install the library first: it changes rarely, so edits to the service only
# invalidate the layers below.
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install .

COPY service/requirements.txt ./service/requirements.txt
RUN pip install -r service/requirements.txt

COPY service ./service

RUN useradd --create-home --uid 10001 app
USER app

EXPOSE 3000

CMD ["sh", "-c", "exec python -m uvicorn --app-dir /app service.api:app --host 0.0.0.0 --port ${PORT:-3000}"]
