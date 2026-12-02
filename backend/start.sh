#!/bin/sh
# Container start-up for hosted deploys (e.g. Render: start command `sh start.sh`):
# Apply migrations, optionally load local demo data, then serve.
set -e
if [ "${SEED_DEMO:-false}" = "true" ] && [ "${ENVIRONMENT:-local}" = "production" ]; then
  echo "Demo data cannot be seeded by this startup script in production." >&2
  exit 1
fi
alembic upgrade head
if [ "${SEED_DEMO:-false}" = "true" ]; then
  python -m app.db.seed
fi
exec uvicorn app.main:app --host 0.0.0.0 --port "${PORT:-8000}"
