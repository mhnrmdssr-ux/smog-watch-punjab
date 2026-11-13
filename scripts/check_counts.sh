#!/usr/bin/env bash
# check_counts.sh – prints row counts for all tables and batch status breakdown

set -euo pipefail

# Use docker exec to run psql in the postgres container
docker exec -i smog_postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /scripts/check_counts.sql
