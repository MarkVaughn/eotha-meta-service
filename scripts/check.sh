#!/usr/bin/env bash
# Local verification entry point. Usage: scripts/check.sh [fast|full]
#   fast  syntax check of every JS file, Prisma schema validation. No database, no file writes.
#   full  fast, then the DATABASE_URL guard, the contract drift check (skips if no sibling ../eotha-contracts checkout), then the gates .github/workflows/ci.yml runs after `pnpm install --frozen-lockfile`:
#         build, migrate deploy, schema drift check, OpenAPI export check, test suite. Needs DATABASE_URL (a database ending in _test).
# Each step is named; the first failure names the step and exits non-zero.
set -uo pipefail

mode="${1:-full}"
case "$mode" in fast | full) ;; *) echo "usage: $0 [fast|full]" >&2; exit 2 ;; esac

root="$(git rev-parse --show-toplevel)" || exit 1
cd "$root" || exit 1

step() {
  local name="$1"
  shift
  echo "==> $name"
  if ! "$@"; then
    echo "FAILED: $name" >&2
    exit 1
  fi
}

syntax_check() {
  local f
  while IFS= read -r f; do
    node --check "$f" || return 1
  done < <(git ls-files '*.js' '*.mjs')
}

validate_schema() {
  # validate only parses the schema; the URL is never connected to.
  DATABASE_URL="${DATABASE_URL:-postgresql://localhost:5432/validate_only}" pnpm exec prisma validate
}

require_test_database() {
  if [ -z "${DATABASE_URL:-}" ]; then
    echo "DATABASE_URL is not set; point it at a dedicated Postgres database whose name ends in _test." >&2
    return 1
  fi
  local name
  name="$(node -e 'process.stdout.write(new URL(process.env.DATABASE_URL).pathname.slice(1))')" || return 1
  case "$name" in
    *_test) ;;
    *) echo "Refusing to migrate or test database \"$name\": its name must end in _test." >&2; return 1 ;;
  esac
}

step "syntax check (node --check)" syntax_check
step "prisma schema validation" validate_schema
[ "$mode" = fast ] && { echo "check:fast passed"; exit 0; }

export NODE_ENV=test
step "test database guard" require_test_database
step "contract drift (vendored vs eotha-contracts)" bash scripts/check-contract-drift.sh
step "build (prisma generate)" pnpm run build
step "prisma migrate deploy" pnpm exec prisma migrate deploy
step "schema drift check" pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code
step "openapi export (committed vs code)" pnpm run openapi:check
step "test suite (pnpm test)" pnpm test
echo "check passed"
