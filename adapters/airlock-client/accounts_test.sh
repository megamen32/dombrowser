#!/bin/sh
# Pipe to psql -v ON_ERROR_STOP=1. Only a temporary table is used.
set -eu
cd "$(dirname "$0")"
sed '/-- +goose Down/,$d;s/^CREATE TABLE/CREATE TEMP TABLE/' 00001_browser.sql
sed -E 's/^-- name: ([A-Za-z]+) .*/PREPARE \1 AS/' accounts.sql
cat <<'SQL'
EXECUTE SelectAccount('alice','site','work');
EXECUTE EnsureDefault('alice','site');
EXECUTE EnsureDefault('bob','site');
EXECUTE EnsureDefault('alice','other');
CREATE TEMP TABLE original AS SELECT * FROM browser_accounts;
EXECUTE SelectAccount('alice','site','home');
EXECUTE EnsureDefault('alice','site');
EXECUTE SelectAccount('alice','site','work');
DO $$ BEGIN
  IF (SELECT count(*) FROM original) <> 3 OR
     (SELECT count(DISTINCT profile) FROM browser_accounts) <> 4 OR
     (SELECT profile FROM browser_accounts WHERE person='alice' AND site='site'
      ORDER BY selected_at DESC, name LIMIT 1) IS DISTINCT FROM
     (SELECT profile FROM original WHERE name='work') THEN
    RAISE EXCEPTION 'named profile changed or unexpected default created';
  END IF;
END $$;
SQL
