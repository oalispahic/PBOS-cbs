#!/bin/sh
# Applies db/migrations/*.sql in order, exactly once each, and creates the
# application roles. Safe to run repeatedly.
#
# Connection comes from the standard libpq variables (PGHOST, PGPORT,
# PGDATABASE, PGUSER, PGPASSWORD) as the database owner.
# Role passwords come from CBS_DB_PASSWORD, BACKOFFICE_DB_PASSWORD and
# IBANK_DB_PASSWORD (the customer app's channel service).
set -eu

MIGRATIONS_DIR="${MIGRATIONS_DIR:-$(dirname "$0")/migrations}"
: "${CBS_DB_PASSWORD:?CBS_DB_PASSWORD must be set}"
: "${BACKOFFICE_DB_PASSWORD:?BACKOFFICE_DB_PASSWORD must be set}"
: "${IBANK_DB_PASSWORD:?IBANK_DB_PASSWORD must be set (new in migration 006: add it to .env)}"

PSQL="psql -v ON_ERROR_STOP=1 -q -X"

echo "migrate: ensuring roles and migration table"
$PSQL -v cbs_password="$CBS_DB_PASSWORD" -v bo_password="$BACKOFFICE_DB_PASSWORD" -v ib_password="$IBANK_DB_PASSWORD" <<'SQL'
SET client_min_messages = warning;
SELECT format('CREATE ROLE pbos_cbs LOGIN PASSWORD %L', :'cbs_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pbos_cbs') \gexec
SELECT format('ALTER ROLE pbos_cbs PASSWORD %L', :'cbs_password') \gexec
SELECT format('CREATE ROLE pbos_backoffice LOGIN PASSWORD %L', :'bo_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pbos_backoffice') \gexec
SELECT format('ALTER ROLE pbos_backoffice PASSWORD %L', :'bo_password') \gexec
SELECT format('CREATE ROLE pbos_ibank LOGIN PASSWORD %L', :'ib_password')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pbos_ibank') \gexec
SELECT format('ALTER ROLE pbos_ibank PASSWORD %L', :'ib_password') \gexec
ALTER ROLE pbos_ibank SET search_path = cbs;
ALTER ROLE pbos_cbs SET search_path = cbs;
ALTER ROLE pbos_backoffice SET search_path = cbs;
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version     text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);
SQL

for file in $(ls "$MIGRATIONS_DIR"/*.sql | sort); do
  version=$(basename "$file" .sql)
  applied=$($PSQL -tA -c "SELECT 1 FROM public.schema_migrations WHERE version = '$version'")
  if [ "$applied" = "1" ]; then
    echo "migrate: $version already applied"
  else
    echo "migrate: applying $version"
    $PSQL --single-transaction -f "$file" \
      -c "INSERT INTO public.schema_migrations (version) VALUES ('$version')"
  fi
done
echo "migrate: done"
