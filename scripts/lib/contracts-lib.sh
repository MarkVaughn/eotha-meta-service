# Sourced by scripts/check-contract-drift.sh and scripts/sync-contracts.sh: the one pipeline that turns
# generated eotha-contracts TypeScript into the ESM tree vendored under src/lib/contracts/.

# Vendored layout (relative to src/lib/contracts):
#   exploration.js                       standalone copy of eotha/rtse/v1/exploration
#   territory.js                         standalone copy of eotha/internal/v1/territory
#   penalty/<generated tree>             relative-import closure of eotha/internal/v1/penalty_delivery and
#                                        eotha/internal/v1/ship_state
#   commodities.json                     copy of the repository root's commodities.json
CONTRACTS_EXPLORATION_ENTRY="eotha/rtse/v1/exploration.js"
CONTRACTS_PENALTY_ENTRY="eotha/internal/v1/penalty_delivery.js"
CONTRACTS_TERRITORY_ENTRY="eotha/internal/v1/territory.js"
CONTRACTS_SHIP_STATE_ENTRY="eotha/internal/v1/ship_state.js"
# DockedReceipt golden fixtures and ship state vectors in eotha-contracts testdata/, vendored byte for byte under tests/fixtures/contracts/.
CONTRACTS_GOLDEN_FIXTURES="docked_receipt_v3_golden.json docked_receipt_body.schema.json ship_state_vectors.json"
# The base price of every commodity, vendored byte for byte as src/lib/contracts/commodities.json.
CONTRACTS_COMMODITIES="commodities.json"

# contracts_penalty_closure <compiled-dir>: the files of the penalty/ tree, the union of the closures of its two entries.
contracts_penalty_closure() {
  local out="$1" tools penalty ship_state
  tools="$(dirname "${BASH_SOURCE[0]}")/contracts-tools.mjs"
  penalty="$(node "$tools" closure "$out" "$CONTRACTS_PENALTY_ENTRY")" || return 1
  ship_state="$(node "$tools" closure "$out" "$CONTRACTS_SHIP_STATE_ENTRY")" || return 1
  printf '%s\n%s\n' "$penalty" "$ship_state" | LC_ALL=C sort -u
}

# contracts_install <contracts-src-dir>: install the contracts repo's dependencies from its lockfile. pnpm when it
# carries pnpm-lock.yaml; npm until eotha-contracts has migrated, so a checkout from before that still works.
contracts_install() {
  if [ -f "$1/pnpm-lock.yaml" ]; then
    (cd "$1" && pnpm install --frozen-lockfile --reporter=silent)
  else
    (cd "$1" && npm ci --silent)
  fi
}

# contracts_generate <contracts-src-dir>: run the contracts repo's `generate` script with its own package manager.
contracts_generate() {
  if [ -f "$1/pnpm-lock.yaml" ]; then
    (cd "$1" && pnpm run generate)
  else
    (cd "$1" && npm run generate)
  fi
}

# contracts_compile <contracts-src-dir> <out-dir>: compile every gen/ts/eotha binding to ESM with ".js"
# import specifiers. --noCheck: the generated code has Node-typing errors under bare tsc
# (Buffer/globalThis) but emits valid JS.
contracts_compile() {
  local src="$1" out="$2" tools
  tools="$(dirname "${BASH_SOURCE[0]}")/contracts-tools.mjs"
  (cd "$src" && files=() && while IFS= read -r f; do files+=("$f"); done < <(find gen/ts/eotha -name '*.ts' | sort) \
    && ./node_modules/.bin/tsc --ignoreConfig "${files[@]}" --outDir "$out" --rootDir gen/ts \
      --target es2022 --module esnext --moduleResolution bundler --skipLibCheck --noCheck) || return 1
  node "$tools" rewrite "$out"
}
