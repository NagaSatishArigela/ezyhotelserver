#!/bin/sh
# Production entrypoint: apply pending Prisma migrations, then start the API.
#
# - `prisma migrate deploy` only applies migrations committed under
#   prisma/migrations; it never resets data or creates new migrations.
# - Prisma takes a Postgres advisory lock, so two replicas starting at once
#   apply each migration once; the second waits and then finds nothing to do.
# - If a migration fails, the container exits before the new code serves
#   traffic, so the platform keeps the previous deployment running.
# - Set SKIP_DB_MIGRATIONS=true to start without migrating (for example when
#   migrations run as a separate release step).
set -eu

if [ "${SKIP_DB_MIGRATIONS:-false}" = "true" ]; then
  echo "[start] SKIP_DB_MIGRATIONS=true, not applying migrations"
else
  echo "[start] Applying database migrations"
  node node_modules/prisma/build/index.js migrate deploy
fi

echo "[start] Starting API"
exec node dist/main
