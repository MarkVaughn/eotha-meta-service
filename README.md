# Eotha: `eotha-meta-service`

The **Eotha Meta-Game Service** (`eotha-meta-service`) is the core orchestration backend for Eotha. Built on **Node.js 24 (ESM)**, **Fastify**, and **Prisma (PostgreSQL/PostGIS)**, it provides user authentication, space harbor base persistence, game session allocation, and asymmetric cryptographic JWT token minting (via Ed25519) that the Rust-based Real-Time Simulation Engine (RTSE) verifies in-memory.

## Architecture & Features

- **Asymmetric Authentication (Ed25519 / EdDSA)**: Mints cryptographic JWT tokens signed by a private key. The public key is shared out-of-band with the Rust RTSE cluster for zero-latency local verification without database queries.
- **Better Auth identity layer**: [Better Auth](https://better-auth.com) owns users, sessions, linked accounts and the anonymous-guest flow inside this Fastify app and database. Its `user` is the existing `Player` model, so the player id stays the one stable identity across guest, email and Google (Apple later) accounts. See [Authentication model](#authentication-model).
- **Dev Login (`GET /auth/dev-login`)**: Development-only (`NODE_ENV=development`; not routed otherwise). Creates or reuses a persisted pilot with the given callsign and mints the same Ed25519 token a normal login would, for rapid CLI and integration testing. A pilot created by dev login (and an existing dev pilot that has never been granted, holds 0 credits and has no upgraded components) receives `DEV_STARTING_CREDITS` (default 20,000) exactly once, recorded in `Player.devCreditsGrantedAt`, so ship upgrades can be bought; later logins never add more, and guests, linked and registered accounts never get it (they have their own `ACCOUNT_STARTING_CREDITS`, see [Starting credits](#starting-credits)). The first dev login of `Pilot-2-Hamburg` to `Pilot-5-Sydney` also outfits the active ship and sets faction standings once (recorded in `Player.devSeededAt`, ledger reason `DEV_SEED`); `Pilot-1-NY` and other callsigns keep the plain start. The per-callsign tiers and standings are in `DEV_SEED_PILOTS` (`src/config/dev.js`).
- **`NODE_ENV`**: Defaults to `production` when unset. `pnpm run dev` and `.env.example` set it to `development`, the only value that enables `/auth/dev-login`. For what `production` turns off, see [Running the demo with `NODE_ENV=production`](#running-the-demo-with-node_envproduction).
- **Fail-Closed Signing Keys**: The service refuses to start if `keys/private.pem` or `keys/public.pem` is missing (there is no fallback secret). `KEYS_DIR` overrides the `keys/` directory.
- **Separate engine claim key**: Engine-signed claims are verified with a dedicated public key, `CLAIM_PUBLIC_KEY`, never with the login key in `keys/`. See [Engine claim key](#engine-claim-key).
- **Password Hashing**: argon2id. Legacy unsalted SHA-256 hashes still verify and are upgraded to argon2id on the next successful login.
- **Persisted cargo and ore sales**: Each pilot's hold is stored here and handed to the engine in a signed cargo lease; the engine's signed hold snapshots and sale records keep it current and turn a sale into real credits, each sale paid once. See [Cargo persistence and sales](#cargo-persistence-and-sales).
- **Geospatial Space Harbors**: Spatial anchor persistence for players using PostGIS and Uber H3 hexagonal spatial indexing.
- **Session Allocation**: Coordinates player assignment to internal RTSE simulation cluster instances.

---

## Directory Structure

```text
eotha-meta-service/
├── .github/
│   └── workflows/
│       └── ci.yml              # CI/CD workflow
├── keys/
│   ├── private.pem             # Ed25519 Private Key (gitignored)
│   └── public.pem              # Public Key (shared with Rust RTSE)
├── prisma.config.js            # Prisma CLI configuration: schema, migrations and the DATABASE_URL to migrate
├── prisma/
│   ├── schema.prisma           # Database schema (PostgreSQL + PostGIS)
│   ├── migrations/             # Baseline migration (full schema as of the customs release) plus the additive migrations after it
│   └── sql/
│       └── player-mission-list.sql  # One-off step before db push on a single-mission database
├── scripts/
│   └── generate-keys.js        # Ed25519 keypair generation utility
├── src/
│   ├── config/
│   │   ├── auth.js             # Device-id length constants and the account starting credits
│   │   ├── captain.js          # Captain leveling curve, XP table, trait catalog and prerequisites
│   │   ├── combat.js           # Combat constants: crew order catalog, order strength, aggregates, engine-restore multipliers, settlement
│   │   ├── crew.js             # Crew constants, class and rank tables, signing bonuses, wage shares, quirk catalog Q01-Q20
│   │   ├── cargo.js            # Cargo lease rules (lot limit), base ore prices and liquid storage
│   │   ├── dev.js              # Development-login starting credits
│   │   ├── docking.js          # Docked- and undock-receipt validity windows and clock skew
│   │   ├── env.js              # Environment validation via Zod
│   │   ├── expedition.js       # Away-team expedition claim bounds (outcome tiers, away-team size, morale, lot and reputation limits) and the crew manifest lifetime and clock skew
│   │   ├── factions.js         # Faction ids, standing caps (clampStandingsWithCaps), Flying Colors rules
│   │   ├── intel.js            # Station Intel: hour epoch, budget, price list, clearance bands, redaction field whitelists, sighting ring constants
│   │   ├── missions.js         # Mission player rules (per-type limits, cooldown, abandon terms, late cutoff, payout cap, offer clock skew)
│   │   ├── npc.js              # NPC settlement constants: payment window, trade sides, voucher kinds
│   │   └── patterns.js         # Shapes of engine identifiers (H3 cells, station ids, UUIDs)
│   ├── lib/
│   │   ├── attestation/        # Device-attestation verifier registry, Play Integrity policy
│   │   ├── auth.js             # Better Auth instance (Player as user, anonymous plugin)
│   │   ├── captain.js          # Lazy captain creation, XP awards, captain view, the effect ids in force
│   │   ├── retirement.js       # RetiredCaptain snapshot and view
│   │   ├── cargo.js            # Verifies signed cargo manifests and sale records; the cargo fencing rule
│   │   ├── cargo-loss.js       # Verifies the engine's signed cargo loss claims (EOTHA_CARGO_LOSS_V1) and settles each once
│   │   ├── claim-key.js        # Loads the public key engine-signed claims verify against
│   │   ├── combat-orders.js    # The session token's combat claims: crew orders, crew pool, aggregates, the engines-offline countdown
│   │   ├── combat-settlement.js # Verifies the engine's signed combat outcome claims (EOTHA_COMBAT_OUTCOME_V1) and settles each once
│   │   ├── crew-generator.js   # The deterministic hiring board of a station and why a candidate is unavailable
│   │   ├── crew-manifest.js    # Builds and signs the away crew manifest of an expedition start (EOTHA_AWAY_CREW_MANIFEST_V1)
│   │   ├── crew.js             # Active and standby crew, berth checks, the crew revenue share
│   │   ├── departure.js        # The departure effects of an undock receipt, shared by the relay and the engine's report
│   │   ├── docked-receipt.js   # Verifies the engine's signed docked receipts
│   │   ├── expedition.js       # Verifies the engine's signed away-team expedition claims (EOTHA_AWAY_TEAM_CLAIM_V1) and bounds-checks their fields
│   │   ├── expedition-results.js # The expedition results recorded for a pilot: the last one, and the claims refused for good
│   │   ├── hostage.js          # Hostage state of an abandoned passage: accrued penalty, drop-off place, base penalty
│   │   ├── identity.js         # Guest -> linked player conversion
│   │   ├── intel.js            # Station Intel clearance, hourly budget and gather response item view
│   │   ├── intel-offer.js      # Verifies and validates an engine-signed intel item a client relays (EOTHA_INTEL_OFFER_V1)
│   │   ├── intel-voucher.js    # Signs intel unlock vouchers (EOTHA_MISSION_VOUCHER_V1) with the service's voucher key
│   │   ├── mission-claim.js    # Verifies the engine's signed mission completion claims
│   │   ├── npc-settlement.js   # Verifies signed NPC ransom receipts and trade records; signs settlement vouchers
│   │   ├── mission-offer.js    # Verifies the engine's signed mission offers
│   │   ├── undock-receipt.js   # Verifies the engine's signed undock receipts (EOTHA_UNDOCK_RECEIPT_V1) and their freshness
│   │   ├── refresh-tokens.js   # Refresh rotation with reuse detection
│   │   ├── reputation.js       # Standings under the caps, the reputation ledger, the factions claim
│   │   ├── sightings.js        # Per-station departure ring buffer and the engine's hour-start snapshot of it
│   │   ├── ship-state.js       # The engine's ship state reports and the signed resume state
│   │   └── ship.js             # Active ship under the player lock, loadout, token reissue
│   ├── plugins/
│   │   ├── attestation.js      # requireAttestation preHandler
│   │   ├── claim-key.js        # Decorates the claim verification key, requireClaimKey preHandler
│   │   ├── identity.js         # Wires Better Auth and refresh tokens into Fastify
│   │   ├── intel.js            # Decorates the voucher signing key
│   │   ├── prisma.js           # Prisma client lifecycle plugin (node-postgres driver adapter)
│   │   └── security.js         # JWT plugin (Ed25519 / EdDSA), JWKS, key derivation
│   ├── routes/
│   │   ├── jwks.js             # GET /.well-known/jwks.json
│   │   ├── auth/
│   │   │   ├── index.js        # Guest, Register, Login, Refresh, Logout, Link, and Dev-Login routes
│   │   │   └── schema.js       # Fastify JSON request/response schemas
│   │   └── game/
│   │       ├── captain.js      # Captain view and docked trait unlocks
│       ├── captain-retirement.js # Docked captain retirement, succession and Legacy Doctrines
│   │       ├── cargo.js        # Cargo lease, stored hold, manifest relay and ore sale routes
│   │       ├── combat.js       # Combat outcome settlement relay
│   │       ├── crew.js         # Crew roster, hiring board, hire, dismiss, standby and activate
│   │       ├── factions.js     # Docked Flying Colors toggle and Paragon renouncement
│   │       ├── index.js        # Game session allocation routes
│   │       ├── intel.js        # Station Intel pool and gather routes
│   │       ├── npc.js          # NPC ransom and merchant trade settlement routes
│   │       └── schema.js       # Session route schemas
│   └── app.js                  # Fastify server entry point
├── tests/
│   ├── helpers.js              # Test DB guard, throwaway keys, pilot factory
│   └── *.test.js               # Automated test suite (real PostgreSQL)
├── .env.example                # Sample environment configuration
├── package.json
└── README.md
```

---

## Quickstart

### 1. Prerequisites
- **Node.js 24+** (configured in `.nvmrc`)
- **pnpm** (the version is pinned by `packageManager` in `package.json`; run `corepack enable` and it is fetched on first use)
- **PostgreSQL 15+** (required; the service does not start without a database)

### 2. Installation
```bash
pnpm install
```

### 3. Environment Configuration
Copy the sample environment file:
```bash
cp .env.example .env
```
Default configuration:
```ini
DATABASE_URL="postgresql://postgres:postgres@localhost:5432/eotha_meta?schema=public"
PORT=3000
HOST="0.0.0.0"
# Optional (defaults shown): token and session lifetimes, Better Auth settings
# ACCESS_TOKEN_TTL_SECONDS=900
# REFRESH_TOKEN_TTL_DAYS=30
# SESSION_TTL_DAYS=90
# ACCOUNT_STARTING_CREDITS=500  # credits a new email or Google account starts with, and a guest receives once when it links an account
# DEV_STARTING_CREDITS=20000  # one-time credits for a new /auth/dev-login pilot (development only)
# Public base URL of the service as browsers reach it, including a proxy path prefix (see "Sign in with Google")
# BETTER_AUTH_URL=https://demo.eotha.com/api
# Sign in with Google: on only when both are set (see "Sign in with Google")
# GOOGLE_CLIENT_ID=
# GOOGLE_CLIENT_SECRET=
# Lets guest and password sign-in run without device attestation outside development (a browser demo)
# ALLOW_UNATTESTED_SIGNIN=true
# Signs the combat claims into session tokens and settles combat outcomes, for engines running with RTSE_COMBAT (see "Combat claims"); off by default
# COMBAT_ENABLED=true
# BETTER_AUTH_SECRET=  # defaults to a key derived from keys/private.pem
# Public key that engine-signed claims verify against (see "Engine claim key")
# CLAIM_PUBLIC_KEY=    # 64 hex characters, the raw Ed25519 public key
# CLAIM_PUBLIC_KEY_FILE=  # alternatively a file holding that hex or a PEM public key
# Fixed ws:// or wss:// URL of the RTSE gateway handed to clients (see "Gateway address")
# GATEWAY_WS_URL=wss://gateway.example.com/session
# Private RTSE control-plane auth (see "Trusted penalty delivery"): a random 32+ character development
# credential, or comma-separated verified TLS client-certificate SHA-256 fingerprints in production
# INTERNAL_RTSE_CREDENTIAL=
# INTERNAL_RTSE_MTLS_FINGERPRINTS=
# The engine's private internal listener (its RTSE_INTERNAL_PORT), asked for a new player's spawn standing
# and a won fight's war privateering with INTERNAL_RTSE_CREDENTIAL (see "Session response"); unset, new
# players start with none and no fight earns privateering
# RTSE_INTERNAL_URL=http://localhost:9090
# Key id RTSE's enforcement-projection key ring associates with keys/public.pem
# ENFORCEMENT_ISSUER_KEY_ID=eotha-meta-service-v1
# Station Intel (see "Station Intel"): the key that signs intel unlock vouchers, expedition crew manifests and
# NPC settlement vouchers (see "NPC credit ransoms and merchant trade")
# INTEL_VOUCHER_PRIVATE_KEY_FILE=  # PEM Ed25519 private key; not the login key and not the claim key
# INTEL_VOUCHER_KEY_ID=eotha-meta-service-voucher-v1
```

The service and the Prisma CLI (through `prisma.config.js`) both read `DATABASE_URL` from the environment or `.env`. Prisma 7 connects through node-postgres (`@prisma/adapter-pg`), not a Rust query engine. The service still honours the URL's `schema` (default `public`) and `connection_limit` (unset, the pool holds up to 10 connections), and keeps the engine's 5 s connect timeout and 300 s idle lifetime. Other Prisma 6 URL parameters such as `pool_timeout`, `connect_timeout` or `pgbouncer` have no effect, and `sslmode` follows node-postgres semantics.

### 4. Generate Asymmetric Cryptographic Keys
Generate the Ed25519 keypair inside `./keys/`:
```bash
pnpm run keys:generate
```

### 5. Generate Prisma Client
```bash
pnpm run build
```

### 6. Run the Service
For local development with hot reload:
```bash
pnpm run dev
```
For production:
```bash
pnpm start
```

### 7. Run Test Suite
Tests run against a real PostgreSQL database through Prisma and sign with throwaway Ed25519 keypairs (a login key and a separate claim key), so they need no `keys/` files and no `CLAIM_PUBLIC_KEY`. Use a dedicated database whose name ends in `_test` (the suite refuses to run against any other):
```bash
export DATABASE_URL="postgresql://postgres:postgres@localhost:5432/eotha_meta_test?schema=public"
pnpm exec prisma migrate deploy
pnpm test
```

#### Local checks and pre-commit hook
- `pnpm run check` runs what CI runs after `pnpm install --frozen-lockfile`, fastest first: syntax check, Prisma schema validation, the contract drift check, `pnpm run build`, `prisma migrate deploy`, the schema drift check and `pnpm test`. It needs `DATABASE_URL` set to a `_test` database (it refuses any other), names the failing step and exits non-zero.
- `scripts/check-contract-drift.sh` regenerates the contract bindings from `eotha-contracts` main and fails if the vendored copies under `src/lib/contracts/` differ. Point `CONTRACTS_DIR` at a checkout (default `../eotha-contracts`); locally it skips when none exists, and CI (job `Contract Drift`) requires it: the job needs the `CONTRACTS_READ_TOKEN` secret and fails without it, except on fork PRs and Dependabot runs, where GitHub provides no secrets and it skips. The check covers `exploration.js` and the whole `penalty/` tree, which must be exactly the relative-import closure of `penalty_delivery` and `ship_state`, so a newly required generated file that is not vendored (or a vendored file no longer needed) is drift. It also requires the DockedReceipt golden fixtures under `tests/fixtures/contracts/` (`docked_receipt_v4_golden.json`, `docked_receipt_body.schema.json`; `tests/docked-receipt-golden.test.js` loads them) and the ship state vectors (`ship_state_vectors.json`; `tests/ship-state.test.js` loads them) to equal contracts' `testdata/` byte for byte, and `src/lib/contracts/commodities.json` (the base commodity prices) to equal contracts' `commodities.json` byte for byte. Fix drift with `scripts/sync-contracts.sh`, which re-vendors all of it from the sibling checkout.
- `pnpm run check:fast` is the quick subset (syntax check and schema validation); it needs no database and writes no files.
- `pnpm run hooks:install` opts in to `.githooks/pre-commit`, which runs `check:fast` before each commit (it sets `core.hooksPath`; nothing installs it automatically). Skip it for one commit with `git commit --no-verify`; undo with `git config --unset core.hooksPath`.

### Database migrations
`prisma/migrations` builds a database from empty: `20261027000000_baseline` creates the whole schema as it stood before the customs release, and the later migrations apply on top of it. Create or update a database with:
```bash
pnpm exec prisma migrate deploy
```
`pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code` exits 0 when the database matches `schema.prisma`.

**An environment already built with `prisma db push`** has tables but no migration history, so `migrate deploy` would try to create them again. Tell Prisma which migrations the database already contains, then deploy the rest. A migration counts as contained when the database already has everything it adds (its tables and columns), whichever release created it. List them with `pnpm exec prisma migrate status` and compare against the migration SQL.

- **Database already up to date with the current `schema.prisma`** (the usual case: `db push` has been run on every release). Mark **all** migrations as applied and do not run `migrate deploy` over them:
  ```bash
  for dir in prisma/migrations/*/; do
    pnpm exec prisma migrate resolve --applied "$(basename "$dir")"
  done
  pnpm exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code   # expect no difference
  ```
- **Database from an older release** (it stops before some of the later migrations). Mark the baseline and every later migration it already contains as applied, then `pnpm exec prisma migrate deploy` applies the remainder in order. For a database from before the customs release that is only `pnpm exec prisma migrate resolve --applied 20261027000000_baseline`.

**Do not let `20261030000000_penalty_delivery_authority` run over a database that already has `Player.authorityRevision`.** Its table and column changes are guarded and harmless to repeat, but its backfill is not: it sets `authorityRevision = 1` and `authorityNotBeforeMs` to the current time for every pilot that has a customs seizure, mining violation or station lockout, or a customs flag. On a database that already carries authority state this lowers revisions already issued and invalidates those pilots' unexpired access tokens. The backfill is intended only for the one-time move from a database without authority columns, where it fences existing penalised pilots at revision 1 and logs them out of old tokens. Check first with `SELECT 1 FROM information_schema.columns WHERE table_name = 'Player' AND column_name = 'authorityRevision';` and mark the migration applied if a row comes back.

Never edit an applied migration; add a new one with `pnpm exec prisma migrate dev`. Since Prisma 7 neither `migrate dev` nor `db push` regenerates the client, so run `pnpm run build` after a schema change.

### Release image
Pushing a release (checkpoint) tag, CalVer `YYYYMMDD` or `YYYYMMDD.N` such as `20261115` or `20261115.1`, runs `.github/workflows/release-image.yml`. It builds the `Dockerfile` for `linux/arm64` (the Hetzner demo server; built under QEMU) and `linux/amd64`, and pushes the **private** image `ghcr.io/markvaughn/eotha-meta-service:<tag>`, tagged with exactly the release tag and never `latest`, so the tag of the code is the tag of the running image. It runs only on tag pushes (and a manual run that names an existing tag), authenticates with the repository's `GITHUB_TOKEN` (`packages: write`), and needs no personal access token. Keep the package private (the first publish creates it that way) and let the demo server pull it with a token that has `read:packages`.

The image has no private key: the workflow builds with `GENERATE_KEYS=0` (a plain `docker build` still generates a throwaway pair). Mount a directory holding `private.pem` and `public.pem` over `/app/keys` (or set `KEYS_DIR`), so the login key survives upgrades. The service refuses to start without it. The image does not migrate on start; it ships the Prisma CLI and `prisma/migrations`, so run a one-shot step against the same `DATABASE_URL` before starting a new release (after reading [Database migrations](#database-migrations) for a database built with `db push`):
```bash
docker run --rm -e DATABASE_URL ghcr.io/markvaughn/eotha-meta-service:<tag> pnpm exec prisma migrate deploy
```
The build fails if the generated Prisma Client (with its WebAssembly query compiler) or the Prisma schema engine for the platform (`linux-arm64-openssl-3.0.x` on arm64), which `migrate deploy` runs, is missing.

---

## API Endpoints

### Authentication & Meta
- `GET /health`
  - Health check endpoint returning `{ status: "healthy", service: "eotha-meta-service" }`.
- `GET /auth/dev-login`
  - Development only (`NODE_ENV=development`). Grants the one-time `DEV_STARTING_CREDITS` to a dev pilot (see above). Query parameters: `callsign` (default `DevPilot`), `latitude`, `longitude`, `h3` (default `8828308281fffff`).
  - Creates or reuses the pilot (and harbor) in the database; returns a signed Ed25519 JWT token, the WebSocket gateway URL (`gateway_ws_url`, see [Gateway address](#gateway-address)), and the pilot profile.
- `POST /auth/register` (attested; development only, `404` unless `NODE_ENV=development`)
  - The address is not verified, so the route stays off elsewhere until it is.
  - Body `{ email, password, callsign, latitude, longitude, h3Index, deviceId }` (`deviceId` as for login).
  - Registers a new player with an initial Space Harbor anchor coordinate and Uber H3 cell index. The new account starts with `ACCOUNT_STARTING_CREDITS` (default 500; see [Starting credits](#starting-credits)).
- `POST /auth/guest` (attested)
  - Body `{ deviceId, latitude?, longitude? }` (`deviceId` is a client-generated random id, 16-128 chars, kept in the device keychain; `latitude` and `longitude` are where the browser reports the player is, used only to place a new player's home harbor, see [Session response](#session-response)). The first call from a device creates an anonymous player; later calls resume it. Returns `{ token, refreshToken, expiresIn, gateway_ws_url, created, player }` (see [Session response](#session-response)). Once the guest has linked an account the device id is refused with `409 device_account_linked`; sign in with the account instead.
- `POST /auth/login` (attested)
  - Body `{ email, password, deviceId }`. `deviceId` (16-128 chars) is required because the attestation nonce is bound to it.
  - Validates credentials and returns `{ token, refreshToken, expiresIn, gateway_ws_url, player }` (see [Session response](#session-response)).
- `POST /auth/refresh`
  - Body `{ refreshToken }`. Rotates the refresh token and returns a new access token in the same shape as login (see [Session response](#session-response)). A token that was already rotated revokes its whole family (`401 refresh_token_reused`).
- `POST /auth/logout`
  - Body `{ refreshToken }`. Ends that login.
- `POST /auth/link/email` (Protected, guests only; development only, `404` unless `NODE_ENV=development`)
  - The address is not verified, so the route stays off elsewhere until it is.
  - Body `{ email, password, callsign? }`. Links an email and password to the calling guest, keeping the player id, so nothing is lost and guest-only restrictions lift (see [Guest hull lock](#guest-hull-lock)). The guest receives `ACCOUNT_STARTING_CREDITS` once, with the conversion (see [Starting credits](#starting-credits)). Returns a fresh access token.
- `POST /auth/google/start`, `GET /auth/callback/google`, `POST /auth/google/exchange` (only when Google is configured)
  - Sign in with Google for a browser client; see [Sign in with Google](#sign-in-with-google).
- `GET /.well-known/jwks.json`
  - The Ed25519 public key as a JWK Set (`kid` is the RFC 7638 thumbprint, also set in every token header).

(attested) endpoints require `X-Attestation-Platform` (`play-integrity`, `app-attest` or `device-check`) and `X-Attestation-Token`; see [Device attestation](#device-attestation).

### Trusted penalty delivery (private)
- `POST /internal/v1/rtse/penalty-events`
  - Server-side delivery of an engine-signed `CustomsSeizureClaim`, `MiningViolationNotice`, (with `COMBAT_ENABLED`, see [Combat settlement](#combat-settlement)) `CombatOutcomeClaim` or (eotha-contracts 1.39.0, see [Engine-delivered cargo losses](#engine-delivered-cargo-losses)) `CargoLossClaim`. Body is a protobuf `PenaltyDelivery` (`application/x-protobuf`); the response is a protobuf `PenaltyDeliveryAck` whose status is `APPLIED`, `DUPLICATE`, `RETRYABLE` or `REJECTED`. The ack is sent only after an idempotent, nonce-keyed settlement commits the consequences and the pilot's `authorityRevision` together; delivery is at-least-once, so redelivery answers `DUPLICATE`. An applied or duplicate ack carries a signed `EnforcementProjection`. A bad envelope or source proof is `REJECTED`, as is a validly signed claim the settlement refuses on its merits (such as a mission that cannot be inspected, reported as `KIND_PROOF_MISMATCH` because the contract has no closer reason); a missing pilot or a settlement that failed before commit is `RETRYABLE`. The contracts (`PenaltyDelivery`, `PenaltyDeliveryAck`, `EnforcementProjection`) are in eotha-contracts (`internal/v1/penalty_delivery.proto`). The client relay endpoints (`POST /game/missions/seizure`, `POST /game/factions/mining-violation`) remain during migration.
- `GET /internal/v1/rtse/players/:pilotId/authority`
  - The pilot's current signed `EnforcementProjection` (protobuf), for RTSE session updates and strict reconnect admission; `404 PILOT_NOT_FOUND` for an unknown pilot.
  - These routes and the two under [Ship state](#ship-state-and-session-resume-private) require workload identity: the `X-Eotha-Workload-Credential` header matching `INTERNAL_RTSE_CREDENTIAL`, or a verified mTLS client certificate whose SHA-256 fingerprint is in `INTERNAL_RTSE_MTLS_FINGERPRINTS`. A player `Authorization: Bearer` token is always refused with `401 WORKLOAD_CREDENTIAL_REQUIRED`. Source proofs verify against `CLAIM_PUBLIC_KEY`. Login JWTs carry an `authority_revision` claim; RTSE admits a reconnect only at the pilot's current revision, so an older token cannot bypass a penalty.
- `GET /ready`
  - `200 { status: "ready", checks }` when the database, claim key and internal workload credential are all available, otherwise `503 { status: "not_ready", checks }`. `GET /health` only reports that the process is reachable.

### Ship state and session resume (private)
The service keeps where each pilot's ship is, so a reconnect or an engine restart neither moves it nor leaves a dock without a normal undock. The engine is the only writer; the client takes no part, and no token carries the state. The contract, with its ordering, delivery and resume rules and limits, is eotha-contracts' README, "Ship state and session resume" (`internal/v1/ship_state.proto`). Both routes take protobuf (`application/x-protobuf`) and the workload identity above. One state is kept per pilot (`PilotShipState`), not a history.
- `POST /internal/v1/rtse/ship-state`
  - Body `ShipStateReport`, answered `200` with a `ShipStateReportAck`. Under the pilot's lock, in one transaction, an `undock_receipt` is applied once per nonce with the effects and replay record of `POST /game/ship/undock` (the relay's 15 minute window does not refuse it, but a receipt older than that window skips the FLAKY departure roll and logs no sighting), then the state replaces the stored one only if its `state_order` is higher: `APPLIED`, else `SUPERSEDED`. `REJECTED` (nothing committed): bytes that are not a report, an unknown pilot, no `state` or `position`, coordinates not finite or in range, a heading not finite, a `state_order` of 0 or above the signed 64-bit range, a `docked` without a 16-byte station id and a Res 8 shaped `system_h3`, or an `undock_receipt` that does not verify, names another pilot or comes with `state.docked`. `RETRYABLE` (`retry_after_ms` 1000): a failure before commit, or a receipt while no claim public key is configured. A report raises no authority revision and makes no token stale.
- `GET /internal/v1/rtse/players/:pilotId/admission`
  - `SessionAdmission`: the signed `EnforcementProjection` as `.../authority` answers it, plus `resume_state` (the encoded `ShipResumeState`) and `resume_signature` (Ed25519 over `EOTHA_SHIP_RESUME_V1` and those bytes, under the same key and `ENFORCEMENT_ISSUER_KEY_ID`), both empty for a pilot with no stored state. With `COMBAT_ENABLED`, a ship disabled in place after a combat defeat also carries its restore countdown, `engines_offline_started_at_ms` and `engines_offline_until_ms`, while it runs (see [Combat settlement](#combat-settlement)). `404 PILOT_NOT_FOUND`.

`POST /game/ship/undock` stays, so the client can show a departure at once; it never changes the stored ship state.

### Economy
- `POST /game/trade/sell` (Protected)
  - Sells `METAL` or `GAS` from the pilot's harbor stock. The stock decrement, trade record and credit increment commit together; a sale the stock cannot cover is refused with `409`.
- `POST /ship/upgrade` (Protected)
  - Body `{ componentType, targetTier, qualityGrade?, dockedReceipt }` (`qualityGrade` is `CHEAP`, `BASIC` or `ARTISAN`, default `BASIC`; see [Outfitting quality and pricing](#outfitting-quality-and-pricing)). Raises a component tier (or, at the same tier, regrades it; a request that changes neither tier nor grade, including tier 0 for an absent part, is refused with `400` and charges nothing), but only for a pilot the engine has vouched is docked (see [Docked upgrades](#docked-upgrades)): without a valid `dockedReceipt` it answers `403` with `docked_receipt_required`, `docked_receipt_invalid` or `docked_receipt_expired`, and `503 CLAIM_KEY_NOT_CONFIGURED` when no claim public key is configured. A dock refuses what its signed catalog does not stock with `403 component_not_stocked`, `tier_not_stocked` or `quality_not_stocked`. The credit cost (`TIER_UPGRADE_COST` in `src/config/components.js`, summed per tier step, then priced by quality and standing) is deducted in the same transaction as the tier change; insufficient credits return `402`. Guests are refused `HULL` upgrades with `403 guest_hull_locked` (see [Guest hull lock](#guest-hull-lock)). `LANDER` upgrades are refused with `403 lander_restricted_guest_or_t1` for guests and for ships whose `HULL` is below Tier 2; nothing is charged or changed. No component other than `HULL` may be fitted above the hull's tier + 1 (`maxComponentTierForHull` in `src/config/components.js`; a Tier 2 hull tops out at Tier 3 parts): a higher `targetTier`, a same-tier regrade of a part already above the cap included, answers `400 tier_above_hull_cap` with `maxTier` and `hullTier`, and charges nothing; parts already fitted above it stay. A request that would take `CARGO` below Tier 2 while the stored hold has liquids aboard answers `400 refusal_cargo_liquids_aboard` (see [Meteoroids and comets](#meteoroids-and-comets)).

- `POST /ship/repair` (Protected)
  - Body `{ dockedReceipt, componentTypes? }`. Restores every damaged component (or only `componentTypes`) to 100 % `healthPct`, at a price per missing point that rises with the component's tier (`repairCreditsPerPct` in `src/config/components.js`: 0.2 % of the part's list price at its tier, at least 5 credits, so 5 / 5 / 6 / 16 / 40 for tiers 1 to 5 and 5 / 5 / 17 for the lander's three), while docked (the same receipt rules as upgrades, plus the station lockout in [Customs](#customs)). Each part costs the `repairCost` the loadout quotes for it (see `GET /ship/loadout`). Returns the loadout with `cost`, `credits`, `repaired: [{ type, healthBefore, cost }]` and a re-signed `token`; `409 nothing_to_repair`, `402` when the balance cannot cover the cost (nothing is charged), `403 station_locked_out`.

- `GET /ship/loadout` (Protected)
  - The active ship's components and `ship_attributes`, including `passengers_aboard` (see [Passengers aboard](#passengers-aboard)). Each component `{ type, tier, quality, healthPct, repairCreditsPerPct, repairCost }` carries its repair price as `POST /ship/repair` would charge it now (`repairQuote` in `src/config/components.js`): `repairCreditsPerPct` credits per missing `healthPct` point and `repairCost` credits to restore it to 100, both `0` for an absent (Tier 0) part, which is never repaired. Repairing every damaged part costs the sum of their `repairCost`s, and every response that returns the loadout carries the same fields.
- `POST /ship/dev/passengers` (Protected, **development only**)
  - Body `{ passengersAboard }`. A testing aid, not a game feature (passengers board when a mission is accepted): this sets the active ship's passenger count directly. It is registered only when `NODE_ENV` is not `production` (a production server answers `404`). A count above the ship's `passenger_capacity` is refused with `400 passengers_exceed_capacity`; on success it returns the loadout and a re-signed `token` carrying the new count.

### Cargo
All Protected. See [Cargo persistence and sales](#cargo-persistence-and-sales).
- `POST /game/cargo/lease`
  - No body. Issues a new cargo lease, which fences every earlier one, and returns `{ token, cargo: { lease_id, generation, lots, used_m3 } }`: the stored hold and a re-signed access token carrying it in its `cargo` claim, to connect to the engine with. Call it before every new engine connection.
- `GET /game/cargo`
  - `{ lease_id, generation, lots, used_m3 }`: the stored hold, for display while no engine session is connected (`lease_id: null`, `generation: 0` and no lots before the first lease).
- `POST /game/cargo/manifest`
  - Body `{ manifest }`: an engine-signed `CargoManifest`. Returns `{ applied }`: `true` when it became the stored hold, `false` for a stale snapshot of the same session (nothing changes). `403 cargo_manifest_invalid` (bad signature, or another pilot's), `409 cargo_superseded`, `409 cargo_lease_unknown`, `503 CLAIM_KEY_NOT_CONFIGURED`.
- `POST /game/cargo/sell`
  - Body `{ saleRecord }`: an engine-signed `SaleRecord` (V3, lots carrying their provenance). Credits its `totalCredits`, less the [amnesty](#regulated-mining-and-ore-trade-factions-stage-f5) on poached ore sold at home and plus the active Quartermaster's [ore sale bonus](#crew), once and stores its `remaining` hold, in one transaction. Returns `{ credits, total_credits, grossCredits, crewShareCredits, netCredits, crewPayouts, lots, replayed }` and, with a Quartermaster aboard, `oreSaleBonusCredits`; `credits` is the new balance, `lots` the stored hold and `total_credits` the gross credited (the signed total and the bonus); the crew, active and on standby, take their [revenue share](#crew) of it, so the pilot is credited `netCredits = grossCredits - crewShareCredits` (`crewPayouts` lists each member's part). A replay of the same record answers `200` with the first sale's bonus and split (`oreSaleBonusCredits`, `grossCredits`, `crewShareCredits`, `netCredits`), the current balance and `replayed: true`, and pays nothing. With a docked receipt for the sale's station the answer also carries `amnestyCredits` and `domesticReputation` when non-zero (see [Regulated mining and ore trade](#regulated-mining-and-ore-trade-factions-stage-f5)). `403 docked_receipt_required` / `docked_receipt_wrong_station` (poached ore of a faction's system sold without a receipt for that very station), `403 sale_record_invalid`, `409 cargo_superseded` (the ore stays in the stored hold), `409 cargo_lease_unknown`, `409 credit_overflow` (nothing changes; the record stays creditable), `409 sale_nonce_conflict` (another pilot's sale already used the nonce), `503 CLAIM_KEY_NOT_CONFIGURED`.
- `POST /game/cargo/clear-export`
  - Body `{ dockedReceipt }`: a current docked receipt for a station of a faction's system. Pays the export toll on the stored ore mined in that system under that faction whose status is `DOMESTIC_OR_FREE` (mined legally, which the engine stamps under a permit or exemption) or `PERMITTED_UNDECLARED_EXPORT` (poached ore is left untouched), and marks it `EXPORT_CLEARED`; see [Regulated mining and ore trade](#regulated-mining-and-ore-trade-factions-stage-f5). Returns `{ success, system_h3, faction_id, cleared_lots, value_credits, toll_bp, toll_credits, credits, cargo, token }`, the cleared hold being a new cargo lease the token carries. `403 docked_receipt_required` / `docked_receipt_invalid` / `station_locked_out`, `409 export_not_regulated` (an independent dock), `409 nothing_to_clear`, `402 toll_unaffordable` (nothing changes).

### NPC credit ransoms, merchant trade and rescue rewards
All Protected. See [NPC settlement](#npc-settlement).
- `POST /game/npc/ransom`
  - Body `{ ransomReceipt }`: an engine-signed `NpcRansomReceipt`. Debits `amountCredits` once per `(pilot, encounterId)` and returns `{ voucher, credits, replayed }`. `403 npc_ransom_receipt_invalid`, `402 insufficient_credits` (with `cost_credits` and `credits`), `409 npc_payment_expired`, `409 npc_nonce_conflict`, `503 npc_voucher_key_not_configured`, `503 CLAIM_KEY_NOT_CONFIGURED`.
- `POST /game/npc/trade`
  - Body `{ tradeRecord }`: an engine-signed `NpcTradeRecord`. A `BUY` debits `totalCredits` and stores `remaining` as the hold, and returns `{ voucher, credits, lots, replayed }`. A `SELL` credits exactly `totalCredits`, split with the crew's [revenue share](#crew), stores `remaining` under the cargo fencing rule and returns `{ credits, total_credits, grossCredits, crewShareCredits, netCredits, crewPayouts, lots, replayed }`, plus `crew_morale` and `token` when they apply. `403 npc_trade_record_invalid`, `402 insufficient_credits`, `409 npc_payment_expired`, `409 npc_purchase_superseded`, `409 cargo_superseded`, `409 cargo_lease_unknown`, `409 npc_nonce_conflict`, `409 credit_overflow`, `503 npc_voucher_key_not_configured` (`BUY` only), `503 CLAIM_KEY_NOT_CONFIGURED`.
- `POST /game/npc/rescue`
  - Body `{ rescueReward }`: an engine-signed `NpcRescueReward` (eotha-contracts 1.35.0), relayed from `NpcRescueResult.reward`. Settles it once per `nonce` and once per `(pilot, rescueId)`: credits `credits`, split with the crew's [revenue share](#crew), and awards the captain XP and standing of [Rescue rewards](#rescue-rewards). Returns `{ credits, grossCredits, crewShareCredits, netCredits, crewPayouts, giftItems, captainXp, captainLevel, traitPointsAvailable, reputation, replayed }`, `reputation` being `{ factionId, delta, standing }` or `null`, plus `crew_morale` and `token` when they apply. A repeat answers `200` with `replayed: true`, the first settlement's `grossCredits`, `crewShareCredits`, `netCredits`, `giftItems`, `captainXp` and `reputation` (`{ factionId, delta }`), and the current balance, and awards nothing. `403 npc_rescue_reward_invalid`, `409 npc_nonce_conflict`, `409 credit_overflow` (nothing changes; the reward stays creditable), `503 CLAIM_KEY_NOT_CONFIGURED`.

### Missions
All Protected. See [Mission offers](#mission-offers).
- `GET /game/missions/cooldown?originId=<dock uuid>`
  - `{ active, remaining_ms, available_at_ms }`: whether the pilot's per-origin cooldown after a completion or abandon at that dock is still running. The board itself comes from the engine (`ClientFrame.mission_board_request`); this service builds none.
- `POST /game/missions/accept`
  - Body `{ offer, dockedReceipt }`: an engine-signed `MissionOffer` and a docked receipt at its origin (none for a [survivor passage](#mission-offers), which is accepted in flight). Returns `{ active, token }`, the `ActiveMission` and a re-signed token whose `passengers_aboard` includes the boarded passengers (plus `crew_morale` when a covert contract cost the [By-the-Book](#morale-seniority-and-crew-capabilities-phase-3) crew morale). Refusals, in the order they are checked: `403 mission_offer_invalid` (bad signature, or issued to another pilot), `410 mission_offer_expired`, `403 docked_receipt_required` / `docked_receipt_invalid` / `docked_receipt_expired` (as for upgrades), `403 not_docked_at_origin`, then `409 mission_already_active` (this mission is already held), `409 covert_mission_limit_reached` (one covert mission is already held, `limit: 1`), `409 mission_limit_reached` (with `type` and `limit`), `409 origin_on_cooldown` (with `remaining_ms`), `409 mission_already_completed`, `409 mission_abandoned` (the pilot abandoned this mission before), `403 armed_ship_required` (a [convoy escort](#mission-offers) offered to a ship without working weapons; `error` is `Escort missions need an armed ship.`) and `400 insufficient_berths` (with `available_berths`). A classified offer (one carrying `intel_lead_id` and `unlock_voucher_nonce`) also needs the pilot's unspent, unexpired [Station Intel](#station-intel) unlock for that lead (`intel_lead_id`) and nonce: `403 intel_unlock_required`, `409 intel_unlock_used`, `410 intel_unlock_expired`, `409 mission_already_unlocked` (another unlock of the pilot already redeemed that mission), checked after `mission_already_active`; accepting records the offer's mission on the unlock. `503 CLAIM_KEY_NOT_CONFIGURED` when no claim public key is configured. See [Mission offers](#mission-offers).
- `GET /game/missions/active`
  - `{ missions, limits, active, standings }`: every `ActiveMission` the pilot holds, oldest first; the most of each type a pilot may hold (`MISSION_LIMITS`, see [Missions held per type](#missions-held-per-type)); `active`, the oldest mission or `null`, kept for clients that hold one mission; and `standings`, the pilot's reputation by faction (see [Late completion, abandon and reputation](#late-completion-abandon-and-reputation)). `hostages` (present only while there are any) lists the passengers of abandoned passages still aboard, each the contract's `HostageState` (`mission_id`, `hostage_started_at_ms`, `accrued_penalty` as of `as_of_ms`, `required_berths`). A mission stored before offers were engine-signed (legacy id, no exact destination, or no signature) can never be claimed, so it is deleted on first read and listed in `cancelled_missions: [{ mission_id, reason: "format_changed", message }]` (the first also as `cancelled_mission`); nothing was charged.
- `POST /game/missions/abandon`
  - Body `{ missionId, dockedReceipt }`, the held mission to abandon; it may be left out while only one is held, and is otherwise refused with `400 mission_id_required`. `dockedReceipt` is optional and says where the ship is docked; abandoning is allowed docked or in flight. `404` when no such mission is held; a receipt is refused as for upgrades (`403 docked_receipt_invalid` / `docked_receipt_expired`, `503 CLAIM_KEY_NOT_CONFIGURED`) before anything changes. Returns `{ abandoned, mission_id, outcome, reputation_change, hostage?, standings, crew_morale?, docking?, departed_crew?, token }` (`mission_id`, `outcome`, `reputation_change` and `hostage` as in the contract's `MissionAbandonResponse`; `crew_morale` lists the crew who lost morale, see [Crew](#crew)). No payout; the reputation penalty and origin cooldown are in [Late completion, abandon and reputation](#late-completion-abandon-and-reputation). A passage abandoned away from its origin answers `MISSION_ABANDON_OUTCOME_HOSTAGE` with `reputation_change` 0: its passengers stay aboard until `POST /game/missions/disembark`.
- `POST /game/missions/disembark`
  - Body `{ missionId, dockedReceipt }`: the abandoned passage whose hostages to drop, and a docked receipt for the station or outpost where the pilot is docked. Charges the sponsoring faction the penalty in [Late completion, abandon and reputation](#late-completion-abandon-and-reputation), frees the hostages' berths and docks the crew as any receipt does. Returns `{ result, mission_id, place, base_penalty, time_penalty, hostage_minutes, reputation_change, standings, docking?, departed_crew?, token }` with `result` `DISEMBARK_RESULT_SUCCESS` and `place` a contract `DisembarkPlace`. A refusal changes nothing and carries the contract's `DisembarkResult` as `result`: `404` `DISEMBARK_RESULT_UNKNOWN_MISSION` (no such abandoned mission for the pilot), `409` `DISEMBARK_RESULT_NOT_HOSTAGE` (held, completed, cancelled in port or already disembarked), `403` `DISEMBARK_RESULT_RECEIPT_INVALID` / `DISEMBARK_RESULT_RECEIPT_EXPIRED` (also `code` `docked_receipt_required` when the receipt is missing), `503 CLAIM_KEY_NOT_CONFIGURED`. The contract defines the `DisembarkResult` enum but no request message, so the JSON body is this service's.
- `POST /game/missions/complete`
  - Body `{ claim }`: the RTSE-signed completion claim for one of the pilot's held missions (`claim.missionId`); settles the payout once, applies the signed reputation (with any [Flying Colors](#factions-1) bonus, which `reputation_change` includes), starts the origin's cooldown, awards captain XP and disembarks the mission's passengers. Returns `{ success, credits, payout, grossCredits, crewShareCredits, netCredits, crewPayouts, reputation_change, standings, xpGained, currentLevel, traitPointsAvailable, token }` (see [Captain progression](#captain-progression)); `payout` is the signed reward and any Smuggler bonus (`clandestineBonusCredits`, present when one was paid), which the crew, active and on standby, take their [revenue share](#crew) of, so the pilot is credited `netCredits` and `credits` is the new balance; `reputation_change` includes an active Diplomat's bonus. A claim completed after the deadline is still settled up to the late cutoff and refused beyond it with `400 mission_expired`; see [Late completion, abandon and reputation](#late-completion-abandon-and-reputation). `503 CLAIM_KEY_NOT_CONFIGURED` when no claim public key is configured; `403` when the signature does not verify against it. A gather claim also answers `400` when its cargo suffix is missing or misplaced, `409 cargo_superseded` / `409 cargo_lease_unknown`, and adds `lots` to the response; see [Gather completion](#gather-completion).

- `POST /game/missions/seizure`
  - Body `{ claim }`: the engine-signed `CustomsSeizureClaim`; see [Customs](#customs). Returns the capture's consequences and a re-signed `token`; a replay answers the first result with `replayed: true`.
- `GET /game/missions/lockouts`
  - `{ lockouts: [{ station_id, tier, until_ms, remaining_ms }] }`: the station lockouts still running, a customs capture's (its capture tier) and a [combat crime](#combat-settlement)'s (tier `0`). `GET /game/missions/cooldown` also reports `locked_out: true` for a locked-out origin.

### Station Intel
All Protected. See [Station Intel](#station-intel).
- `GET /game/intel/pool?receipt=<url-encoded docked receipt JSON>&stationId=<optional>`
  - The pilot's side of the terminal at the dock, not the pool (the engine builds and signs that and the client fetches it over the game connection; see [Station Intel](#station-intel)): `{ station_entity_id, hour_epoch, clearance, clearance_banner, budget_remaining, budget_total, gathered_intel_ids, unlocks, sightings, next_refresh_at_ms }`. `gathered_intel_ids` are the intel ids gathered this hour; `unlocks` the pilot's unexpired mission voucher unlocks from any dock, `{ intel_id, category, station_entity_id, is_accepted, unlock_expires_at_ms, voucher }`; `sightings` the dock's logged departures as the hour began (`sighting_id, ship_name, captain_name, hull_tier, weapon_tier, shield_tier, flying_colors, is_stealthed, undocked_at_ms`; a masked departure reads `ship_name: "Unregistered Vessel"` and an empty `captain_name`). `403 docked_receipt_required` / `docked_receipt_invalid` / `docked_receipt_expired` / `docked_receipt_station_mismatch` / `station_locked_out`, `403 intel_access_refused` (Nemesis, or Syndicate Tap standing at a dock that is not low-sec).
- `POST /game/intel/gather`
  - Body `{ item, expectedCostCredits, dockedReceipt, stationId? }`, `item` being the `IntelItem` the engine signed, as the client got it in `ServerFrame.intel_pool_response` (proto-JSON, camelCase or snake_case, the station as a UUID or base64 bytes). Only its signed fields are read; a headline, body, veracity or detail sent with it is ignored and never stored or echoed. Spends one budget point and the item's price and returns `{ result, item, voucher?, credits_charged, credits, budget_remaining, budget_total, unlock_expires_at_ms }`: `result` `GATHER_INTEL_ITEM_RESULT_SUCCESS` or `..._ALREADY_GATHERED` (nothing charged; a lead's voucher is returned again), `item` the signed terms with the pilot's `cost_credits`, `budget_cost` and `is_locked`, and **no dossier**: the engine unredacts the item when the client presents the `voucher` over the game connection (`ClientFrame.intel_detail_request`). Every gathered item, of any category, returns a signed `voucher`. Refusals change nothing: `403 intel_item_invalid` (malformed, not signed by the engine's claim key, for another station or system, or terms the engine does not issue), `409 intel_pool_expired` (a signed item of another hour), `404 unknown_intel_item` (a category the pilot's clearance does not read), `403 clearance_too_low` (with `required_standing`), `409 price_changed` (with `cost_credits`), `409 budget_exhausted`, `409 intel_already_unlocked`, `402 insufficient_credits`, `503 intel_voucher_key_not_configured` (every gather returns a voucher), plus the receipt refusals above.

### Captain
All Protected. See [Captain progression](#captain-progression).
- `GET /game/captain`
  - `{ captain: { name, originType, innate?, level, xp, xpForLevel, xpForNextLevel, unlockedTraits, traitPoints, traitPointsAvailable, missionsCompleted } }` (`xpForNextLevel` is `null` at Level 10; `innate` is `{ crewClass, rank, quirkId }` for a captain promoted from the crew, plus `juryRig: { slots, selectedComponentTypes }` for an Engineer).
- `POST /game/captain/trait`
  - Body `{ traitId, dockedReceipt, stationId? }`. Spends one trait point on `traitId` while docked. Returns `{ captain, ship_attributes, token }`, the token re-signed with the new attributes. Refusals answer `{ error: <code>, message, ... }`: `403 docked_receipt_required` (no receipt, or an expired one), `403 docked_receipt_invalid`, `403 docked_receipt_wrong_station` (`stationId` sent and not the receipt's `dockedEntityId`), `409 trait_already_unlocked`, `400 prerequisite_not_met` (with `requiredPointsInBranch` and `currentPoints`), `409 no_trait_points` (with `traitPointsAvailable`), a schema `400` for an unknown trait, and `503 CLAIM_KEY_NOT_CONFIGURED`.
- `POST /game/captain/retire`, `POST /game/captain/doctrine`, `POST /game/captain/jury-rig`, `GET /game/captain/retired`
  - See [Retirement, succession and Legacy Doctrines](#retirement-succession-and-legacy-doctrines-phase-4).

### Crew
All Protected. See [Crew](#crew).
- `GET /game/crew`
  - `{ active, standby, berth, limits }`: the crew aboard, the crew on Harbor Standby, the `berth` of the crew aboard (see [Crew loyalty](#crew-loyalty-factions-stage-f6)) and `limits` (`hullTier`, `activeCrew`, `maxActiveCrew`, `passengerCapacity`, `passengersAboard`, `freeBerths`, `maxStandbyCrew`, `standbyTransferFeeCredits`).
- `POST /game/crew/board`
  - Body `{ dockedReceipt, stationId? }`, the same signed docking proof as hiring (`403 docked_receipt_required` / `docked_receipt_invalid` / `docked_receipt_wrong_station`; `503 CLAIM_KEY_NOT_CONFIGURED`). It replaces `GET /game/crew/board?stationId=`, which is gone (404): the receipt names the station and signs the faction that governs it. The docked station's four candidates for the current 30-minute window, the same for every pilot, with `stationId`, `stationFactionId` (the governing faction the receipt signs, `null` for an independent Free Port), `window` (`startsAt`, `expiresAt`), `credits` and, per candidate, the person, class, rank, home faction, `loyalty` (`{ alpha, beta, gamma }`, see [Crew loyalty](#crew-loyalty-factions-stage-f6)), `luck` (see [Crew luck](#crew-luck-graded-expeditions)), the whole quirk (`quirk.summary` and the numeric `modifiers`), the class `effects`, `baseWageShareBp`, `effectiveWageShareBp`, `signingBonusCredits`, `hireable` and `unavailableReasons: [{ code, label, ... }]` (`INSUFFICIENT_FACTION_REP`, `INSUFFICIENT_CREDITS`, `CLASS_ALREADY_ACTIVE`, `HULL_CREW_CAP_REACHED`, `INSUFFICIENT_FREE_BERTHS`). The candidates are a pure function of the station and the window, and only what stops a pilot hiring them is the pilot's own; a candidate already on this pilot's roster (active or standby) is left out, so the others keep their places and fewer than four may show. `INSUFFICIENT_FACTION_REP` is judged against the pilot's standing with the station's governing faction, not the candidate's home faction (see Hiring terms below).
- `POST /game/crew/hire`
  - Body `{ candidateId, dockedReceipt, stationId? }`; the board hired from is the receipt's `dockedEntityId`. Pays the signing bonus and puts the candidate aboard in one transaction under the pilot's lock. Returns `{ crew, credits, ship_attributes, token }`. Refusals answer `{ error: <code>, message, ... }`: `403 docked_receipt_required` / `docked_receipt_invalid` / `docked_receipt_wrong_station`, `404 candidate_not_found` (not on the current board), `400 hull_crew_cap_reached` (with `maxCrew`), `400 insufficient_free_berths`, `409 candidate_already_hired` (that candidate is already on the roster; checked before the reasons below), `409 class_already_active`, `403 insufficient_faction_rep` (with `requiredScore`, `currentScore`), `402 insufficient_credits` (with `requiredCredits`); each carries the full `unavailableReasons`, and when several apply the first of those in that order is the `error`. `503 CLAIM_KEY_NOT_CONFIGURED`.
- `POST /game/crew/dismiss`
  - Body `{ crewId, dockedReceipt, stationId? }`. Lets a crew member go; the signing bonus is not refunded. Returns `{ dismissed, ship_attributes, token }`. Allowed while the pilot holds a mission. Dismissing a member who was aboard then costs morale: every working crew member left aboard loses `CREW_LEFT_MID_MISSION_MORALE_PENALTY` (8, `src/config/crew.js`; captain traits and quirk shifts apply, floor 0, members already at 0 are skipped), reported as `crew_morale: [{ crewId, crewClass, moraleBefore, morale, moraleBand, moraleLoss }]` (absent when nobody lost any). `409 crew_detained` while customs hold the member; `404 crew_not_found`; receipt refusals as for hire.
- `POST /game/crew/standby`
  - Body as for dismiss. Moves an active crew member to Harbor Standby for 50 cr, freeing their berth and hull crew slot: `{ crew, credits, feeCredits, ship_attributes, token }`. The same detention guard and mid-mission morale cost as dismiss (the stood-down member takes the cost too, and `crew.morale` shows it), plus `409 standby_full` (two at most), `409 crew_not_active` and `402 insufficient_credits`.
- `POST /game/crew/activate`
  - Body as for dismiss. Brings a crew member back from Harbor Standby, free of charge, under the hire's hull, class and berth limits (`400 hull_crew_cap_reached`, `400 insufficient_free_berths`, `409 class_already_active`; `409 crew_not_on_standby`).
- `POST /game/crew/jury-rig`
  - Body `{ crewId, componentTypes, dockedReceipt, stationId? }`; selects an active Engineer's overdrive targets (see below). Novice/Adept/Master allow 0/1/2 distinct installed types from `ENGINES`, `ENERGY`, `RADAR`, `SHIELDS`; `[]` clears the selection. Requires the same verified docking proof as hiring and consumes that dock's ordinary fatigue/recovery. No component purchase, upgrade, downgrade or refund occurs. Returns `{ crew, credits, ship_attributes, token, docking? }`. Errors include `409 jury_rig_slots_exceeded`, `409 COMPONENT_NOT_INSTALLED` (T0/missing), `409 jury_rig_already_max_tier` (T5), `409 crew_not_engineer` / `crew_not_active`, `404 crew_not_found`, receipt `403`s, and schema `400` for duplicate or ineligible types.

### Expeditions
All Protected. See [Planetary expeditions](#planetary-expeditions-schema-claim-verifier-crew-manifest-and-settlement).
- `POST /game/expeditions/crew-manifest`
  - No body. Signs the `AwayCrewManifest` the client presents to the engine when it starts an expedition: `{ manifest }` with the crew fit to land (class, rank, quirk, morale, seniority XP and luck of each), the captain's level, the ship and the nonce of the last expedition result recorded for the pilot. Fresh on every call and valid five minutes. `409 crew_manifest_too_soon` (with `retry_after_ms`) within 5 s of the last expedition's end; `503 crew_manifest_key_not_configured` without the voucher key.
- `POST /game/expeditions/settle`
  - Body `{ claim }`, the engine's signed `AwayTeamClaim`. Settles it once per nonce, and once per site for each pilot: credits less the away team's wage share, captain and seniority XP, morale, trauma, the recovered lots and standing. `403 away_team_claim_invalid`, `400 away_team_claim_from_future`, `409 away_team_claim_replayed`, `409 away_team_claim_unsettleable` (authentic but out of bounds, or for a site this pilot has already landed: recorded, nothing applied), and the refusals that leave the claim redeemable (`409 away_team_crew_not_aboard`, `away_team_crew_traumatized`, `cargo_hold_full`, `credit_overflow`).

### Factions
All Protected. See [Factions](#factions-1).
- `POST /game/factions/colors`
  - Body `{ factionId, dockedReceipt }`, `factionId` one of `alpha`, `beta`, `gamma`, or `null` to stop. Flies that faction's colors while docked; needs a standing of at least 500 with it. Returns `{ success, active_colors, factions, token }`, the token carrying the new `factions` claim. Refusals answer `{ error: <code>, message, ... }`: `403 docked_receipt_required` (no receipt, or an expired one), `403 docked_receipt_invalid`, `403 insufficient_reputation` (with `required: 500` and `current`), a schema `400` for any other faction or a missing `factionId`, and `503 CLAIM_KEY_NOT_CONFIGURED`.
- `POST /game/factions/renounce-paragon`
  - Body `{ currentParagonFactionId, dockedReceipt }`. While docked, lowers the pilot's Paragon standing (800 or more) with that faction to 799, freeing another faction to reach Paragon. Returns `{ success, <factionId>Score, factions, token }` (`gammaScore: 799` for `gamma`). Refusals as for colors, plus `409 not_paragon` (with `current`) when the standing is below 800.
- `GET /game/factions/mining-permits`
  - `{ permits: [{ system_h3, faction_id, expires_at_ms }] }`: the pilot's mining permits that still run.
- `POST /game/factions/mining-permit`
  - Body `{ hailReceipt }`: an engine-signed `StationHailReceipt` (`EOTHA_HAIL_RECEIPT_V1`) for a mining permit hail (`hailIntent` 2) at a faction's station, relayed within 60 s of `issuedAtMs`. No docking is needed. Sells a 2 hour permit for the receipt's system at the pilot's tier price and returns `{ success, replayed, permit, cost_credits, credits, factions, token }`; a permit that still runs is answered, uncharged, with `replayed: true`. `403 hail_receipt_invalid` / `hail_receipt_wrong_intent` / `hail_receipt_expired` / `permit_denied_hostile` / `station_locked_out`, `409 permit_not_required` (an independent system), `402 permit_unaffordable` (nothing changes).
- `POST /game/factions/mining-violation`
  - Body `{ notice }`: an engine-signed `MiningViolationNotice` (`EOTHA_MINING_VIOLATION_V1`). See [Regulated mining and ore trade](#regulated-mining-and-ore-trade-factions-stage-f5). Returns `{ success, replayed, faction_id, system_h3, reputation_change, flagged_until_ms, credits, standings, factions, token }`. `403 mining_violation_invalid`.

### Game Sessions
- `GET /game/session` (Protected)
  - Fetches the active game session and assigned RTSE host for the authenticated pilot.
- `POST /game/session` (Protected)
  - Allocates or updates an RTSE instance assignment for the authenticated pilot. Without a `rtseHost` in the body, the host is chosen as described in [Gateway address](#gateway-address).

### Gateway address

`/auth/dev-login`, `/auth/guest`, `/auth/login`, `/auth/refresh` and `/auth/google/exchange` return the gateway WebSocket address as `gateway_ws_url`, and `POST /game/session` defaults `rtseHost` to a gateway host. Both come from configuration, never from the request:

1. `GATEWAY_WS_URL`, when set, is returned as is (`rtseHost` is its host). Use it to pin a fixed staging or production host, e.g. `wss://gateway.example.com/session`.
2. Otherwise it is `ws://localhost:8080/session` (`rtseHost` `localhost:8080`), the local Minikube gateway port.

`GATEWAY_WS_URL` must be a `ws://` or `wss://` URL with a hostname, an optional port and an optional path, and no credentials (`user:pass@`), query or fragment. The service refuses to start with any other value. `POST /game/session` additionally honours an explicit `DEFAULT_RTSE_HOST` (ahead of `GATEWAY_WS_URL`), and a `rtseHost` in the request body always wins.

Forwarded headers (`x-forwarded-proto`, `x-forwarded-host`) and the `Host` header are ignored: a client can forge them, and the address is returned next to a signed token. Over an ngrok tunnel the dev client therefore derives the address itself: when the server returns a loopback address, its mobile mode builds `wss://<tunnel host>/session` from the tunnel base it already uses for `/auth` and `/game`. That only works when the tunnel fronts the cluster gateway, which routes `/auth` and `/game` to the meta-service and the `/session` WebSocket to the engine (`make gateway`, then `make tunnel-up` in eotha-kube).

---

## Mission offers

The engine is the only source of world data, so it alone decides which docks offer work and what: destinations, payout, time limit, berths, wording, mission id and expiry. While the pilot is docked it answers `ClientFrame.mission_board_request` with `MissionOffer`s it signs with its claim key (`EOTHA_MISSION_OFFER_V1` or `EOTHA_MISSION_OFFER_V2`, layouts in eotha-contracts `rtse/v1/mission.proto`), each bound to the pilot (`pilot_id`) and stamped `offered_at_ms`. The client relays one, with a fresh docked receipt, to `POST /game/missions/accept`. This service keeps no copy of the world: it checks identifiers for syntax only, and checks signatures and its own player rules.

`accept` checks, in order:
1. The offer's signature verifies against `CLAIM_PUBLIC_KEY` (`src/lib/mission-offer.js`) and `pilot_id` is the caller. Every field is signed, the coordinates as their exact IEEE-754 bits.
2. `offered_at_ms` is no more than 5 s ahead of this server's clock (`MAX_OFFER_FUTURE_SKEW_MS`) and `expires_at_ms` has not passed; for a survivor passage, also no more than 120 s have passed since `offered_at_ms` (`RESCUE_PASSAGE_ACCEPT_WINDOW_MS`).
3. The docked receipt is valid, fresh and for the caller (as for upgrades, see [Docked upgrades](#docked-upgrades)), and its `dockedEntityId` and `systemH3` are the offer's `origin_station_id` and `origin_system_h3`. A survivor passage skips this step and the station lockout.
4. Under the player's lock: the pilot does not already hold this mission, has no other covert mission when accepting a covert one, holds fewer than its type's limit (see [Missions held per type](#missions-held-per-type)), the origin is not cooling down (not checked for a survivor passage), the mission was never completed, and the ship has `floor(passenger_capacity) - passengers_aboard` free berths for `required_berths`.

It then stores the offer (`accepted_at_ms` is never earlier than `offered_at_ms`) and boards its passengers. The offer is proto-JSON: snake_case fields, `type` as its enum name, `signature` as standard base64; zero-valued fields may be omitted and 64-bit integers may be strings. Fields the engine did not sign are dropped.

The engine verifies its own signature again when the pilot claims the mission, so `GET /game/missions/active` hands the offer back bit-exact. The coordinates are also stored as text (`exact_destination`) and restored from it, because rows written under Prisma 6 can hold JSON numbers an ulp off.

A **gather** offer (`MISSION_TYPE_GATHER`: deliver a quantity of a rare ore to another dock) carries eight more signed fields, `resource_type`, `min_grade`, `quantity_m3`, `source_body_id`, `source_system_h3`, `source_node_h3`, `source_lat` and `source_lng`, appended to the payload for that type only; passage and research payloads are unchanged. The source coordinates are stored as text too (`exact_source`) and restored like the destination's. An offer of that type missing one of them never verifies.

A **charting** offer (`MISSION_TYPE_CHARTING`: survey a body in another system and return to the origin dock) signs no extra fields. The engine checks the survey before it signs the completion claim.

A **convoy escort** offer (`MISSION_TYPE_CONVOY_ESCORT`: escort a slow merchant to a dock 1 to 3 systems away) signs no extra fields either. The engine runs the escort and signs the completion claim only after the convoy arrived; this service has no route or state of its own for the run. Only an armed ship may accept one: `POST /game/missions/accept` refuses it with `403 armed_ship_required` unless the ship's working weapon damage is above 0, that is its `weapon_dps` ship attribute (the WEAPONS tier, quality and health with the crew and captain effects in force, as `GET /ship/loadout` and the session token's `ship_attributes` carry it). A ship with no WEAPONS fitted, or with its WEAPONS at 0 % health, has none, whatever its Gunner. The check reads the ship under the pilot's lock at accept time, so an offer the pilot was shown while armed is still refused once the weapons are gone. The mission board is the engine's, so this service marks no offer; a client can grey out an escort offer for a ship whose `ship_attributes.weapon_dps` is 0 and give the same reason. Other mission types need no weapons. A pilot who beats off a pirate ambush on the route (combat phase 2B) earns an **ambush bonus**: the engine signs the escort's completion claim at up to 125 % of the offer's `reward_credits`, and this service pays what it signed, refusing more (`400`, as any overpaid claim). The bonus pays credits only: it is no speed bonus, so it earns no extra captain XP and a Perfectionist neither earns nor misses anything by it. Whether an ambush can happen at all is the engine's switch; the fight itself settles as any combat outcome.

A **survivor passage** offer (`MISSION_TYPE_RESCUE_PASSAGE`: carry the survivors of a merchant the pilot rescued that can't be saved to the nearest safe dock) signs no extra fields. It is never on a board: the engine signs it to the pilot at the end of the rescue, and its origin is the wreck (`origin_station_id` the wreck's entity id). It is accepted in flight, with no docked receipt (one sent along is not read) and no station lockout, within 120 s of `offered_at_ms`; the berth check and its limit of one held apply as for any type, and the survivors (`required_berths`, 1 to 4) board. It is handed in like any mission, with the engine's `MissionCompletionClaim` docked at the destination; it has no speed bonus, and its pay and standing (+2 with the merchant's faction, if any) are the signed ones. Abandoning it costs nothing (see [Late completion, abandon and reputation](#late-completion-abandon-and-reputation)).

A completion is settled from the engine-signed `MissionCompletionClaim`. Payout is capped at 125 % of the signed base `reward_credits` (100 % for a survivor passage, which has no speed bonus; a convoy escort has no speed bonus either, but its cap is also 125 %, for the pirate-ambush bonus below), plus the signed `clandestine_bonus_credits` for a clean covert completion only. Each (player, mission) is paid once, and a completion starts a 10-minute cooldown at the origin dock (`MISSION_COOLDOWN_MS`), except a survivor passage's, whose origin is the wreck.

### Faction missions (V2)

Offer fields 30–36 are `visibility`, `archetype`, `opposed_faction_id`, `opposed_reputation_change`, `clandestine_bonus_credits`, `carries_contraband_or_operative`, and `required_flying_colors_faction_id`. Visibility and archetype accept the contracts' enum names or integer values. Nonzero visibility selects the V2 signing domain and suffix (after the gather suffix, if any). An unspecified/omitted visibility selects V1 only when all seven fields are zero/empty; unsigned V1/V2 mixtures are rejected. Previously held V1 missions keep their original signing rules and are not migrated or cancelled.

Completion claims accept camelCase `wasDetected`, `exposureScoreMilli` (0–100000), `opposedReputationChange` and `bribePaidCredits`, defaulting to zero/false. **The stored signed offer selects the claim version**, even for an overt V2 claim whose suffix is all zero. V1 claims cannot carry nonzero V2 fields. Meta trusts the engine's signed detection result: a clean covert claim has zero opposed harm, while a detected claim carries exactly the offer's opposed change. Overt claims have zero attribution fields. A nonzero `bribePaidCredits` (V2 claims only, for a covert mission that carries contraband or an operative) settles a bribed run: see [Customs](#customs).

The claim's signed `rewardCredits` already includes the clandestine bonus: settlement never adds it a second time. The one addition is an active Smuggler's (see [Crew](#crew)): a clean covert completion pays the offer's `clandestine_bonus_credits` at the Smuggler's rate rather than the base 25 %, and the extra credits are paid like the rest of the reward. Crew (active and standby) take their usual share of the entire signed payout, including the bonus. Sponsor reputation retains the Flying Colors bonus and caps. A detected covert completion also applies the signed opposed change to the offer's `opposed_faction_id`, softened by an active Diplomat and without a positive Flying Colors multiplier, in the same transaction as the payout. Sponsor and opposed changes to the three factions are capped together and recorded in one ledger entry. Ledger standing changes use `COMPLETE_COVERT_CLEAN` or `COMPLETE_COVERT_DETECTED`; overt/V1 completions retain `MISSION_COMPLETED`.

At most **one covert mission** may be held across all base types; the existing concurrent overt/V1 limits are unchanged. Login, refresh and every token reissue reconstruct the optional `active_mission` claim from that persisted covert mission. The engine expects snake_case Rust `ActiveMission` JSON: numeric enum values, numeric integer timestamps, and a 64-element signature byte array (not the API's base64 string). The exact signed coordinates are restored before encoding. Accepting or abandoning/completing an overt/V1 mission never replaces or clears covert tracking; abandoning/completing the covert mission omits the claim, which clears engine tracking. Reissues from old caller tokens cannot reintroduce a mission deleted from the database. Token reissues preserve the original expiry as before.

## Late completion, abandon and reputation

The pilot's **standing** with each faction is a `PlayerReputation` row (one per player and faction), an integer clamped to [-1000, 1000]; no row is neutral (0). A mission's reputation goes to its signed `faction_id` when that names a sponsor: `alpha`, `beta`, `gamma` or `independent`. An offer with no `faction_id`, or with any other (the engine's placeholder `faction-<security>` on charting, convoy escort and civilian hidden missions), is tied to no faction: completing or abandoning it, or dropping its hostages, moves no standing, writes no `PlayerReputation` or `ReputationLedger` row and answers `reputation_change: 0`, and its `CompletedMission` or `AbandonedMission` row keeps an empty `factionId`. Its pay, experience and cooldown are unchanged. Every change is made in the transaction that settles or abandons the mission, under the player's lock, so it commits or rolls back with it. Standings with `alpha`, `beta` and `gamma` are also capped (see [Factions](#factions-1)).

**Late completion.** A claim completed after `deadline_ms` is not refused. The engine decays its pay and reputation by mission type and signs the result in the offer's claim layout (unchanged `EOTHA_MISSION_CLAIM_V1` for V1 and `EOTHA_MISSION_CLAIM_V2` for V2 passage, research and charting claims, `EOTHA_MISSION_CLAIM_V3` for gather claims of either), and this service pays the signed `reward_credits` and applies the signed `reputation_change`, which may be negative. It accepts a claim up to the hard cutoff `deadline_ms + min(3 x duration_limit_ms, 24 h)` (`lateCutoffMs` in `src/config/missions.js`) and refuses one beyond it with `400 mission_expired`. A claim never gains more reputation than its offer (`400` otherwise). `CompletedMission` records the faction and the signed `reputationChange`.

**Abandon.** Abandoning pays nothing, costs reputation with the sponsoring faction and starts a cooldown at the mission's origin (`ABANDON_TERMS`). It is allowed while docked, from the port screen, as well as in flight:

| Type | Where | Reputation | Origin cooldown |
|---|---|---|---|
| Research | Docked or in flight | -8 | 15 min |
| Charting | Docked or in flight | -8 | 15 min |
| Convoy escort | Docked or in flight | -8 | 15 min |
| Gather | Docked or in flight; the ore stays in the hold | -10 | 20 min |
| Survivor passage | Docked or in flight: the survivors step off (the engine sees it at the next dock, where it adopts the reissued token), never as hostages | 0 | none |
| Passage | Docked at its origin (`dockedReceipt` at `origin_station_id` in `origin_system_h3`): the passengers step back off | -2 | 5 min |
| Passage | In flight or docked elsewhere: the passengers stay aboard as hostages | 0 at the abandon; the disembark charges it (see Hostages) | none |

An abandon cooldown never ends one already running at that dock sooner. Each abandon is an `AbandonedMission` row (unique per player and mission, with the type, faction, applied `reputationLoss` and `reason`: `in_port_origin`, `in_port_dock` or `in_flight`), and a mission the pilot abandoned is refused on a later accept with `409 mission_abandoned`, so the same offer cannot be taken and dropped again. With the cooldown and the cost of each abandon, accepting and abandoning cannot churn a dock's board for free. Every abandon answers `MISSION_ABANDON_OUTCOME_CANCELLED` (a survivor passage's too, wherever it is abandoned) except a passage abandoned away from its origin, which answers `MISSION_ABANDON_OUTCOME_HOSTAGE` (`reason` `in_flight` or `in_port_dock`).

**Hostages.** The passengers of a hostage passage stay in `passengers_aboard`, so their berths stay occupied across logout: no crew can be hired (`insufficient_free_berths`) and no mission needing those berths accepted until they are dropped. The `AbandonedMission` row keeps the state (`hostageBerths` above 0, `abandonedAt` the start, the origin system and the destination, which the drop-off place is judged against). While docked at any station or outpost the pilot drops them with `POST /game/missions/disembark` and a signed docked receipt; the sponsoring faction then loses reputation (recorded in the ledger as `HOSTAGE_DISEMBARKED`):

| Part | Amount |
|---|---|
| Base, docked at the mission's destination (station and system) | 10 |
| Base, docked at its origin | 12 |
| Base, docked anywhere else | 20 |
| Time, from the abandon to the disembark | 1 per 2 whole minutes (0.5 a minute), at most 60 |

The clock is the service's own and runs at that one rate whether or not the pilot is logged in; the contract's offline slowdown is not applied, since the service does not track presence. Only the hostages' berths are freed (other missions' passengers stay aboard), and the row records `hostageMinutes`, the `reputationLoss` applied and `reason` `hostage_returned`. A hostage state never expires on its own and no other action drops it.

`PlayerReputation`, `AbandonedMission` (and its hostage columns `hostageBerths`, `originSystemH3`, `destinationStationId` and `destinationSystemH3`, 0 or null on existing rows), `CompletedMission.factionId` and `reputationChange` (defaulting to `independent` and `0` on existing rows) and `MissionCooldown.availableAt` (null on existing rows, which keep ending 10 minutes after `completedAt`) are additions only, so existing databases pick them up with `pnpm exec prisma db push`.

## Factions

The three factions are `alpha`, `beta` and `gamma` (`FACTION_IDS` in `src/config/factions.js`). Every change to a standing with one of them is applied through `clampStandingsWithCaps(alpha, beta, gamma, previous)` together with the other two, in the same transaction under the pilot's lock:

1. Each standing is bounded to [-1000, 1000].
2. **Single Paragon**: at most one faction stands at 800 or above; while one does, the others are capped at 799.
3. **Rival cap**: `alpha` and `beta` are rivals. While one stands at 450 or above, the other is capped at 449. `gamma` has no rival.

When two factions contest a status, the one that already held it keeps it, so it is the rising standing that is capped. Standings with any other faction (`independent`, say) are only bounded.

**Flying Colors.** With a standing of 500 or more with a faction, a docked pilot may fly its colors (`POST /game/factions/colors`, stored as `Player.activeColorsFactionId`). A mission for that faction then gains 1.20 times its signed reputation, rounded (`withColorsBonus`; a loss is not multiplied), and `reputation_change` in the completion response is the change with that bonus. A standing change that leaves the flown faction below 500 stops flying its colors.

**Ledger.** Every standing change appends a `ReputationLedger` row: the `reason` (`MISSION_COMPLETED`, `COMPLETE_COVERT_CLEAN`, `COMPLETE_COVERT_DETECTED`, `MISSION_ABANDONED`, `RENOUNCE_PARAGON`, `DOMESTIC_ORE_SALE`, `MINING_VIOLATION`, `EXPEDITION_SETTLED`, `COMBAT_SETTLED`, `COMBAT_PRIVATEERING`, `NPC_RESCUE`, `DEV_SEED` or `SPAWN_TERRITORY`), the `missionId`, the faction the event was for and its `factionDelta`, and the `alphaDelta`, `betaDelta` and `gammaDelta` the caps produced. Rows are never updated.

**Token.** Every access token, minted or reissued, carries `factions: { alpha, beta, gamma, active_colors, mining_permits, active_lockouts, customs_flagged_until_ms, customs_flagged_faction_id }`: the three standings (0 without a row), the flown faction or `null`, the unexpired mining permits `{ system_h3: expires_at_ms }`, the lowercase ids of the stations whose lockout (a customs capture's or a combat crime's) still runs, and, while a mining violation or a [combat crime](#combat-settlement) has the transponder flagged for inspection, when the flag ends (`customs_flagged_until_ms`, else 0) and the faction whose docks inspect the pilot (`customs_flagged_faction_id`, left out when several factions cited the pilot, which the engine reads as every faction). A lockout that ends first stays listed until the token is next reissued (the access token lives 15 minutes).

`Player.activeColorsFactionId` (null on existing rows) and `ReputationLedger` are additions only, so existing databases pick them up with `pnpm exec prisma db push`; existing standings are capped the next time one of them changes.

## Missions held per type

A pilot holds several missions at once, up to a limit per type in `MISSION_LIMITS` (`src/config/missions.js`):

| Type | Held at once |
|---|---|
| `MISSION_TYPE_PASSAGE` | 1 |
| `MISSION_TYPE_RESEARCH` | 3 |
| `MISSION_TYPE_GATHER` | 1 |
| `MISSION_TYPE_CHARTING` | 1 |
| `MISSION_TYPE_CONVOY_ESCORT` | 1 |
| `MISSION_TYPE_RESCUE_PASSAGE` | 1 |

The types are independent, so one passage, three research, one gather, one charting, one convoy escort and one survivor passage mission can be held together. With one passage at a time, that passage owns its passengers; a held survey adds its one surveyor. `accept` counts the held missions of the offer's type under the player's lock, so concurrent accepts cannot pass the limit. Each held mission is a `PlayerMission` row, unique per (player, mission); its type is the signed offer's `type`. Complete and abandon address one mission by id. The per-origin cooldown is shared by all types.

A database created while a pilot could hold only one mission (`PlayerMission.playerId` unique) needs one step before `db push`, which would otherwise refuse to add the (player, mission) unique index without `--accept-data-loss`:
```bash
pnpm exec prisma db execute --file prisma/sql/player-mission-list.sql
pnpm exec prisma db push
```
The script adds that index, which the existing rows (one per player) already satisfy, so `db push` only drops the old one and every row is kept. It is safe to run again and does nothing on a database without the table.

### Gather completion

A gather claim signs under `EOTHA_MISSION_CLAIM_V3` (no fallback to an older domain; a V2 offer's attribution suffix follows the cargo suffix) and also signs the pilot's cargo position and hold, each lot with its provenance (`originSystemH3`, `originFactionId`, `customsStatus`): `leaseId` and `sessionId` (lowercase hyphenated UUIDs of the 16 bytes), `cargoSeq` and `remaining` (the whole hold after the delivered ore left it, as `CargoLot`s; omitted when empty). The suffix is required exactly when the stored offer's signed `type` is GATHER and refused (400) on any other. In `POST /game/missions/complete`, after the mission and `CompletedMission` checks and in the same transaction as the payout, the claim goes through the cargo fencing rule (see [Cargo persistence and sales](#cargo-persistence-and-sales)): applied or already in the lineage, it pays, stores `remaining` as the hold and ends the mission; superseded (409 `cargo_superseded`) or naming no lease of the pilot's (409 `cargo_lease_unknown`), it changes nothing and the ore stays in the stored hold. A payout that would overflow the balance rolls the hold write back too. The response adds `lots`, the stored hold.

## Passengers aboard
Taking off takes 0.5 s longer per passenger, so the real-time engine needs the ship's manifest. Each ship stores its count in `Spaceship.passengersAboard` (integer, default `0`) and it travels as `ship_attributes.passengers_aboard` (`ShipAttributes.passengers_aboard`, field 19, in eotha-contracts `common/v1/ship.proto`): in the signed access token, in the `ship` of a dev-login response and in `GET /ship/loadout`, and it is recomputed whenever the token is minted or reissued.

The count never exceeds the berths the crew leave free, `ship_attributes.passenger_capacity - ship_attributes.crew_aboard` (capacity from the LIFE_SUPPORT tier; see [Crew](#crew)): the attributes clamp it on every read, and `POST /ship/upgrade` writes the clamped count back if a component change leaves it above the new capacity.

Passengers board when a passage, survivor passage or research mission is accepted (`passengers_aboard += required_berths`; a survey carries one surveyor, a gather, charting or convoy escort mission none, and each counts against berth capacity like any passenger) and disembark when it is completed, abandoned at its origin (a survey, gather, charting, convoy escort or survivor passage mission abandoned anywhere) or, for an abandoned passage, dropped by `POST /game/missions/disembark` (never below zero); each of those responses carries a re-signed token. `POST /ship/dev/passengers` sets the count directly for testing; it exists only outside production. Existing databases pick up the new column with `pnpm exec prisma db push`.

## NPC settlement

The meta-service half of pirate credit ransoms and merchant trade (eotha-contracts 1.27.0, `rtse/v1/simulation.proto` and its README, "Credit ransoms and merchant trade"). The engine owns no credits: it signs what is to be spent or paid, the client relays it, and this service settles it, each request in one transaction under the pilot's lock. Nothing is re-priced.

**Request encoding.** Records are camelCase proto-JSON, as cargo records are: `encounterId`, `tradeId`, `merchantEntityId`, `leaseId` and `sessionId` are lowercase hyphenated UUID spellings of their 16 bytes, `nonce` and `signature` standard base64, uint64s numbers or decimal strings, `side` the enum name or number, lots `CargoLot` objects. An omitted `expiresAtMs` is 0 (a sale). The signature must verify under `CLAIM_PUBLIC_KEY`, `pilotId` must be the token's `sub`, the amount must be above 0 and `expiresAtMs` must be `issuedAtMs + 20000` on a receipt or `BUY` and 0 on a `SELL`.

**Voucher.** `{ issuer_key_id, pilot_id, kind, receipt_nonce, amount_credits, settled_at_ms, signature }`, `kind` 1 for a ransom and 2 for a purchase, bytes as base64, signed under `EOTHA_NPC_SETTLEMENT_V1` with the voucher key (`INTEL_VOUCHER_PRIVATE_KEY_FILE`, see [Station Intel](#station-intel)). It is signed only from a committed debit; a repeat of the settlement gets the same voucher with nothing debited or written, even after the receipt has expired.

**Rules** (`src/routes/game/npc.js`, rows in `NpcSettlement`):

| Settlement | Settled once per | Deadline | Hold | Credits |
|---|---|---|---|---|
| Ransom | `(pilot, encounterId)` | `expiresAtMs`, by this service's clock | untouched | debited whole or not at all |
| Purchase (`BUY`) | `nonce` | `expiresAtMs` | `remaining` is stored, in the debit's transaction; refused unless the record would write ([the fencing rule](#cargo-persistence-and-sales): in lineage is not enough) | debited whole or not at all |
| Sale (`SELL`) | `nonce` | none | stored, or already ahead in the same lease and session | `totalCredits`, less the crew's share |

A sale to a merchant pays the signed total, with no Quartermaster ore sale bonus and no `deferCrewPay`: the crew take their share at once. It happens at no station, so there is no amnesty and no domestic standing; which lots a merchant takes is the engine's rule.

The open limits are the contract's: a ransom debited for an encounter that has already ended is not refunded, and a paid purchase is lost if a later cargo record without the goods is stored and the session ends before the engine gets the voucher.

### Rescue rewards

The meta-service half of a repaired merchant's reward (eotha-contracts 1.35.0, "Rescue outcomes"). The engine decides the outcome and signs an `NpcRescueReward` under `EOTHA_NPC_RESCUE_V1`; the client relays it to `POST /game/npc/rescue`. `rescueId` and `merchantEntityId` are UUID spellings of their 16 bytes, an omitted `merchantFaction` is `""`, omitted `credits` 0 and omitted `giftItems` empty. The reward is refused unless the signature verifies under `CLAIM_PUBLIC_KEY`, `pilotId` is the token's `sub`, `merchantHullTier` is 1 to 3 and exactly one of `credits` above 0 and `giftItems` is set. Nothing expires: like a sale, it is paid however late it is relayed.

| Merchant hull tier | Captain XP | Standing |
|---|---|---|
| 1 | 40 | +2 with `merchantFaction` |
| 2 | 60 | +2 |
| 3 | 80 | +2 |

- **Credits.** Paid as a sale is (row `RESCUE` in `NpcSettlement`): the crew take their revenue share at once, and the settlement counts for crew utilization, the Engineer being utilized (it helped with the repair).
- **Trade goods.** A reward of goods pays no credits. The engine has already loaded the `TRADE_GOODS` lot and signed it in a forced `CargoManifest`, which `POST /game/cargo/manifest` stores; `giftItems` is only echoed. The goods sell at a station through `POST /game/cargo/sell` like any lot, at the price the engine signs (base price 150 from `commodities.json`, a gift lot being grade 1 at full purity); merchants never buy them.
- **Standing** goes to `alpha`, `beta` or `gamma` only, through the usual caps, ledgered as `NPC_RESCUE`. A merchant flying no faction's colors gives none.
- **XP** is raised by the captain's XP doctrines like any award (`src/config/rescue.js` holds the table).

## Cargo persistence and sales

The pilot's hold lives here, not in the engine session, so it survives reconnects, and selling ore at a station pays real credits into `Player.credits`. The engine alone decides what is in the hold, each lot's grade and purity, and what a sale is worth: it signs every change with its claim key, and this service verifies those records and stores the newest hold its fencing rule admits. It never re-prices a sale, and computes a hold by subtraction only for a cargo loss the engine delivered that the fencing rule cannot store (see [Engine-delivered cargo losses](#engine-delivered-cargo-losses)). The contract (`CargoLot`, `CargoManifest`, `SaleRecord` V2 and the `cargo` lease claim) is in eotha-contracts (`rtse/v1/cargo.proto`, `rtse/v1/simulation.proto` and its README, "Cargo lease claim").

**The lease.** Before every new engine connection the client calls `POST /game/cargo/lease`. Under the pilot's lock it adds a `CargoLease` row: the next `generation`, a fresh UUID `id` and a copy of the stored hold. That row is now the pilot's current lease, which fences every earlier one. The response's token is the presented access token re-signed (same `exp`, fresh `ship_attributes`) with one more claim, which the engine loads when a connection begins with it:

```json
"cargo": { "lease_id": "0b8b1c8e-5b0e-4c6e-9a53-3f4b2f0f6a11", "lots": [{ "resource_type": "TITANIUM", "units_milli": 12500, "grade": 4, "purity_bp": 8000 }] }
```

Tokens reissued for any other reason (upgrades, missions, dev passengers) drop `cargo`, so a stale hold is never loaded.

**The records.** The engine signs a `CargoManifest` (`EOTHA_CARGO_MANIFEST_V2`; the sale is `EOTHA_SALE_RECORD_V3`; both sign each lot's provenance, which the stored hold keeps as `origin_system_h3`, `origin_faction_id` and `customs_status` when set) (the whole hold, at most every 10 s while it changes and when a docking completes) and, on a sale, a `SaleRecord` whose `remaining` is the whole hold after it. Each carries its position `(lease_id, session_id, seq)`: the lease the session loaded, a random 16-byte id of the engine session, and a `seq` that strictly increases within that session. The client relays them in proto-JSON camelCase, with `leaseId` and `sessionId` as lowercase hyphenated UUID spellings of their 16 bytes, `nonce` and `signature` as standard base64, uint64s as numbers or decimal strings, and lots as `CargoLot` objects (`resourceType` 1 to 32 characters, `grade` 1 to 5, `purityBp` 0 to 10000, at most 32 lots):

```json
{
  "saleRecord": {
    "pilotId": "<JWT sub>",
    "stationId": "07070707-0707-4707-8707-070707070707",
    "items": [{ "resourceType": "TITANIUM", "unitsMilli": 12500, "grade": 4, "purityBp": 8000 }],
    "totalCredits": 720,
    "soldAtMs": 1791811012345,
    "nonce": "<base64, 16 bytes>",
    "leaseId": "0b8b1c8e-5b0e-4c6e-9a53-3f4b2f0f6a11",
    "sessionId": "5f2c0a9e-1d3b-4c7a-8e6f-0a1b2c3d4e5f",
    "seq": 8,
    "remaining": [],
    "signature": "<base64, 64 bytes>"
  }
}
```

The verifiers (`src/lib/cargo.js`) mirror the signing layouts and fixed vectors of eotha-contracts `scripts/check-cargo-manifest-vector.js` and `scripts/check-sale-record-vector.js`, and `tests/cargo.test.js` asserts this service reproduces both. No record expires on a clock; `issuedAtMs` and `soldAtMs` are informational.

**The rule** (`applyCargoWrite`). Every record passes it inside its transaction, under the pilot's lock:

| Outcome | When | Manifest | Sale |
|---|---|---|---|
| applied | The lease is the current one, its session is unbound or this one (the first applied write binds it), and `seq` is above the last applied | Stored: `{ applied: true }` | Credited, and `remaining` stored |
| in lineage | The lease's bound session is this one and it already applied a `seq` at or above this one | Nothing stored: `{ applied: false }` | Credited, nothing stored: the stored hold already lacks the ore |
| superseded | Anything else: a newer lease, another session on the lease, or a fenced lease that never reached this `seq` | `409 cargo_superseded` | `409 cargo_superseded`; the ore stays in the stored hold |
| unknown | The pilot has no lease with that id (another pilot's included) | `409 cargo_lease_unknown` | `409 cargo_lease_unknown` |

A sale is credited at most once, by its nonce (`CargoSale.nonce` is unique); the credit uses the same overflow guard as mission payouts. The client answers a `409 cargo_superseded` by flushing what it still holds, leasing again and reconnecting. A sale that never reached this service leaves the ore in the stored hold, which the next lease restores: the pilot keeps the ore or the credits, never both and never neither.

The hold belongs to the pilot (one active ship). A pilot with no lease has an empty hold, and session-only cargo from before this change is not imported. `CargoLease` and `CargoSale` are new tables, so existing databases pick them up with `pnpm exec prisma db push`, which only creates tables, indexes and foreign keys.

### Engine-delivered cargo losses

Cargo an NPC takes (a pirate surrender or boarding, or the forfeit of a lost fight) would otherwise reach this service only through the forced `CargoManifest` the client relays, so a client that withheld it, or disconnected, kept the cargo. From eotha-contracts 1.39.0 the engine also signs a `CargoLossClaim` (`EOTHA_CARGO_LOSS_V1`, verified against `CLAIM_PUBLIC_KEY`) for each such loss of at least one lot in a leased session and delivers it itself on `POST /internal/v1/rtse/penalty-events` as `PENALTY_KIND_CARGO_LOSS` (`delivery_id` `CARGO_LOSS:<pilot_id>:<lowercase-hex-nonce>`). The claim repeats the forced manifest's position `(lease_id, session_id, seq)` and its hold (`remaining`), and lists what left the hold (`lots_taken`) and why (`cause`, with the encounter or fight as `cause_id`). The kind needs no flag. A claim with a `lease_id`, `session_id`, `cause_id` or `nonce` that is not 16 bytes, an unspecified or unknown `cause`, an empty `lots_taken` or a bad signature is `REJECTED` as `INVALID_SOURCE_PROOF`; its age is never checked.

`settleCargoLoss` (`src/lib/cargo-loss.js`) applies it in one transaction under the pilot's lock:

| The stored lineage | What is written | Ack |
|---|---|---|
| This pilot already settled this `nonce`, or this `cause_id` | Nothing | `DUPLICATE` |
| The claim passes the fencing rule (`applyCargoWrite` answers applied) | `remaining` becomes the stored hold | `APPLIED` |
| The same lease and session already applied this `seq` or a later one (the client relayed the manifest first) | Nothing: the hold already lacks the cargo | `APPLIED` |
| Anything else: a newer lease, another session, a lease the pilot does not hold | `lots_taken` comes out of the current hold, which is stored as a new `CargoLease` of the next generation, even when nothing could be taken | `APPLIED` |
| The pilot has no lease | Nothing: there is no hold | `APPLIED` |

The new lease of the fourth row fences every earlier one, so a session that loaded the cargo before the loss was stored can no longer write it back: its records are answered `409 cargo_superseded` and the client leases again, as for any superseded record. Each taken lot's `units_milli` come out of the stored lots of its `resource_type`, first those that also match its grade, purity and three provenance fields, then the others, each in stored order; never more than there is, and a lot left empty is dropped. Every `APPLIED` settlement raises the pilot's authority revision, so a token issued before it, a cargo lease token included, is no longer admitted. The settlement is kept as a `CargoLossLedger` row (unique per pilot by `nonce` and by `causeId`), whose `holdOutcome` is `stored`, `in_lineage`, `taken` or `no_hold` for the rows above. `CargoLossLedger` is a new table (migration `20261208000000_cargo_loss_ledger`); nothing existing changes.

## Docked upgrades

Ship upgrades are offered only while docked, and the client cannot be trusted to say so. The engine therefore signs a short-lived **docked receipt** on request (`DockedReceipt` in eotha-contracts `rtse/v1/simulation.proto`), the client relays it in the `dockedReceipt` field of `POST /ship/upgrade`, and this service verifies it exactly as it verifies chart and mission claims: an Ed25519 signature over a domain-separated, length-prefixed payload, checked against `CLAIM_PUBLIC_KEY` (never the login key). The verifier is `src/lib/docked-receipt.js`; the layout and a fixed test vector are in the contracts repository (`scripts/check-docked-receipt-vector.js`), and `tests/docked-receipt.test.js` asserts this service reproduces it.

```json
{
  "componentType": "HULL",
  "targetTier": 2,
  "dockedReceipt": {
    "pilotId": "<JWT sub>",
    "dockedEntityId": "07070707-0707-4707-8707-070707070707",
    "systemH3": "8828308281fffff",
    "dockedAtMs": 1791811000000,
    "issuedAtMs": 1791811012345,
    "nonce": "<base64, 16 bytes>",
    "controllingFactionId": "",
    "outfittingStock": [{ "componentType": 1, "maxTier": 3 }, { "componentType": 9, "maxTier": 4 }],
    "stockedQualityMask": 12,
    "artisanMaxTier": 3,
    "dockClass": 1,
    "dockableKind": 3,
    "wealth": 1,
    "securityLevel": 3,
    "signature": "<base64, 64 bytes>"
  }
}
```

`controllingFactionId` is the faction that governs the station's system, `alpha`, `beta` or `gamma`, or `""` for an independent system (`independent` is never a value). It is signed, so the hiring gate reads it from the engine, not from the client. The receipt is signed under `EOTHA_DOCKED_RECEIPT_V4` (eotha-contracts 1.40.0), the only layout: a V1 receipt (the old domain, no faction), a V2 receipt (no catalog) or a V3 receipt (no dock profile) never verifies and is refused as `docked_receipt_invalid` rather than read as independent, as a dock that stocks everything or as a dock of known kind, and a receipt without the field, or with any other value, is a schema `400`. The engine and this service switch layouts together: while only one of them signs or verifies V4, every docked action that needs a receipt is refused.

The receipt also carries the station's **dock profile**, signed with the rest as enum numbers (never names; a missing one, or a name, is a schema `400`): `dockClass` (`DockClass`: orbital station 1, solar station 2, moon outpost 3, planet outpost 4), `dockableKind` (`DockableKind`: research 1, mining 2, trading 3, colony 4), `wealth` (`Wealth`: thriving 1, comfortable 2, struggling 3, destitute 4) and `securityLevel` (`SecurityLevel`: high 1, low 2, null 3). `0` (`UNSPECIFIED`) is a valid signed value, what the engine signs for something it does not know about the dock. `stationServices` in `src/lib/outfitting-station.js` reads the profile for the services that depend on it: `dockableKind` and `wealth` are the signed values, with `UNSPECIFIED` and any number this service does not know read as unknown; `isLowSecDock` is true for a `LOW` or `NULL` dock; `requireKnownDockableKind` is on, so a dock of unknown kind qualifies for no service that needs the kind (the infirmary, landers); and `isMajorShipyard` is always false, since the receipt does not say so.

The receipt also carries the station's **outfitting catalog**, derived by the engine and signed with the rest: `outfittingStock` is the highest tier it stocks per component type (`componentType` is the contracts' `ComponentType` number, `maxTier` at least 1, the hull included, a type with no entry not stocked), `stockedQualityMask` is a bitmask over `QualityGrade` (bit `n` for grade `n`: `CHEAP` 2, `BASIC` 4, `ARTISAN` 8) and `artisanMaxTier` is the tier Artisan work stops at when the dock caps it (independent space: 3), `0` for no cap. The entries must be strictly ascending by `componentType`, with no `UNSPECIFIED` type or tier 0 and bit 0 of the mask clear: anything else never verifies. An empty catalog is valid (the dock stocks nothing). `POST /ship/upgrade` refuses an upgrade the catalog does not cover with a `403` (`upgradeStockRefusal` in `src/lib/outfitting-station.js`, checked in this order, before anything is charged): `component_not_stocked` (no entry for the type; `componentType`, `maxTier: 0`), `tier_not_stocked` (`targetTier` above the type's `maxTier`; `componentType`, `maxTier`) and `quality_not_stocked` (the requested grade, `BASIC` by default, is not in the mask, or it is `ARTISAN` above `artisanMaxTier`; `componentType`, `qualityGrade`, and `artisanMaxTier` for the cap). The lander is not in the engine's catalog and keeps its own stock rules (see the Planetary Lander paragraph in [Planetary expeditions](#planetary-expeditions-schema-claim-verifier-crew-manifest-and-settlement)), and a tier 0 request (removing a part) buys nothing, so it is not checked.

`dockedEntityId` is the lowercase hyphenated UUID of the station or outpost (outposts count as docked); the signed bytes are its raw 16. A receipt of the wrong shape is a schema `400`, and so is one whose JSON types differ from the contract's (a numeric-string timestamp is refused, not coerced; `dockedReceiptTypeViolation` in `src/lib/docked-receipt.js`, run for every route's body). Otherwise the checks run before any transaction, so a refusal charges and changes nothing, and each answers `403` with a `code`:

| `code` | When |
|---|---|
| `docked_receipt_required` | No `dockedReceipt` in the body. |
| `docked_receipt_invalid` | `pilotId` is not the token's `sub`, or the signature does not verify against the claim key. |
| `docked_receipt_expired` | `issuedAtMs` is more than `DOCKED_RECEIPT_TTL_MS` (5 minutes) in the past or more than `DOCKED_RECEIPT_MAX_SKEW_MS` (5 s) in the future, or `dockedAtMs` is after `issuedAtMs`. The client should fetch a new receipt and retry once. |

Both constants are in `src/config/docking.js`; the age (`now - issuedAtMs`) is logged at debug level so clock drift shows up. Enforcement is hard, with no environment flag. A receipt is **not single-use**: it can serve several upgrades inside its window, and `nonce` is signed but not tracked, so the real bound on an upgrade after undocking is the 5 minute window. This service does not check that the entity is a known station, because the engine is the only authority on what it can dock at. The docked check runs before the guest hull lock, so an undocked guest is told to dock first.

## Outfitting quality and pricing

Each installed component has a quality grade (`ShipComponentRecord.quality`: `CHEAP`, `BASIC`, `ARTISAN`; rows that predate the column are `BASIC`). `GET /ship/loadout` lists it per component. What a dock stocks is enforced from the signed docked receipt (see [Docked upgrades](#docked-upgrades)); the rules below are in `src/config/outfitting.js`.

- **Effectiveness**: `computeShipAttributes` scales a component's performance attributes (hull and shield points, ranges, capacities, speed, ...) by `CHEAP` 0.85, `BASIC` 1.0, `ARTISAN` 1.18; a sensor cooldown is divided by it. Tiers, masses, berths, `hull_tier` and `sensor_tier` are structural and never scale. Speed stays at or below 343 m/s. Quality does not change the hull budget.
- **Price**: `max(floor, round(qualityBase x wealth x (1 - min(0.70, discount)) x hostile) + surcharge)`, floor = max(25, 25% of the list price). `qualityBase` is the new part's value (`CHEAP` 0.6x, `BASIC` 1x, `ARTISAN` 2.5x the tier prices from tier 0, so a tier-1 part is worth 250 cr) less the value of the part replaced, so buying cheap and regrading never undercuts the grade outright. Wealth is 1.0: no price multiplier reads the receipt's signed `wealth` yet.
- **Regrade**: a better grade over a fitted part (same tier or on the way up) adds a labor surcharge of 15% of the replaced part's value (Basic to Artisan: 15% of its Basic value). A lower grade is refused with `400 quality_downgrade_refused`, so omitting `qualityGrade` (Basic) on an Artisan part is refused too; the one exception is an essential component's free tier-1 Basic starter part, which may become a Cheap part as its tier rises (the Cheap tier steps cost 0.6x). A tier-1 part regrades like any other (Basic to Artisan: 375 + 38 cr).
- **Standing** with the faction the docked receipt names (none for an independent dock): Unfriendly (-499..-150) +30%, Neutral 0, Friendly (150..449) -10%, Trusted (450..799) -15%, Flying Colors (500+ flying that faction's colors) -25%, Paragon (800+) -35%. Hostile (-500 and below) is refused at civilian terminals with `403 terminal_barred_hostile`; a low-sec dock (`stationServices.isLowSecDock` in `src/lib/outfitting-station.js`: the receipt signs `securityLevel` `LOW` or `NULL`) instead refits them on the black market at 2.5x-3.0x (fixed per dock). The response adds `qualityGrade`, `standingBand` and `blackMarket`.
- **Damage**: below 50% `healthPct` a component's advanced mechanics are off: `sensor_tier` is capped at 1 and the reserved outfitting capability bits (0x20, 0x100, 0x200) owned by it would clear (none is owned or granted yet: granting them belongs to station capability verification, M1-2); baseline stats keep scaling linearly with health, except `sensor_range_m`, which follows the capped `sensor_tier` instead. Crew capability bits are not gated by damage.

## Captain progression

Every pilot has one `Captain`. It is created at Level 1 (0 XP, no traits, named after the pilot) the first time the pilot logs in or its ship is next locked by any game route, so pilots from before captains need no backfill. `Captain` is a new table: existing databases pick it up with `pnpm exec prisma db push`, which only creates the table, its unique index and its foreign key.

**XP** is awarded only inside the transaction that records a verified engine-signed claim, so a replayed or concurrent duplicate, which that record refuses, earns nothing, and nothing the client sends sets it. Values are in `src/config/captain.js`:

| Source | XP |
|---|---|
| `POST /game/missions/complete`, passage | `100 + 40 x distance_hexes + 10 x required_berths` |
| research | `120 + 50 x distance_hexes` |
| charting | `120 + 50 x distance_hexes` |
| gather | `150 + 60 x route`, the route (origin to source to destination) read from the signed `duration_limit_ms` (`route x 5 min + 5 min`) |
| convoy escort | `150 + 60 x distance_hexes` |
| survivor passage | `60 + 40 x distance_hexes + 10 x required_berths` (the survivors) |
| any mission paid above its offer (the engine's speed bonus), except a convoy escort's ambush bonus | the above `x 1.25`, rounded down |
| `POST /game/charts/register-planet` | `35`, the first time the planet is registered |
| `POST /game/charts/claim-system` | `150`, once per system |

Those three responses add `xpGained`, `currentLevel` and `traitPointsAvailable` when XP is awarded. A late completion earns full XP; abandoning earns none.

**Levels** follow cumulative XP, `round_to_50(180 x (L - 1)^1.75)`: 0, 200, 600, 1250, 2050, 3000, 4150, 5400, 6850 and 8400 XP for Levels 1 to 10. Each level from 2 to 10 grants one trait point (9 in all).

**Traits** are 18, six per branch (Helmsman `H1`-`H6`, Astrogation `S1`-`S6`, Command `C1`-`C6`): three Tier I, two Tier II and one Tier III capstone. A Tier II trait needs 2 points already spent in its branch, a capstone 4. They are unlocked through `POST /game/captain/trait`, only with a valid docked receipt (see [Docked upgrades](#docked-upgrades)), under the pilot's lock, so a point is never spent twice. The ship traits are folded into `computeShipAttributes` and signed into every token from then on:

| Trait | Effect |
|---|---|
| `H1_TRIM_THRUSTERS` | `max_speed_mps x 1.08` (never above 343) |
| `H2_HARBOR_PILOT` | `docking_time_mult x 0.8` |
| `H3_BULKHEAD_PACKING` | `cargo_capacity_m3 x 1.15` |
| `H4_MODULAR_CABINS` | `passenger_capacity + 2` |
| `H6_FLEET_CAPTAIN` | hull subsystem budget `+ 1`, one more crew slot |
| `S1_LONG_BASELINE` | `radar_range_m` and `identification_range_m x 1.2` |
| `S2_PULSE_CYCLING` | `sensor_cooldown_mult x 0.85`, `sensor_range_m x 1.2` |
| `S3_RESONANCE_EAR` | `tuning_tolerance_hz + 25`, `extraction_rate_mult x 1.1` |
| `C3_COLD_RUNNING` | `stealth_rating + 0.15` |
| `C1_HARD_BARGAINER` | crew wage shares `x 0.85`, signing bonuses `x 0.75` |
| `C2_SHORE_CONTACTS` | new crew start with 10 more morale |

`docking_time_mult`, `extraction_rate_mult` and `tuning_tolerance_hz` (contracts `ShipAttributes` fields 21-23) are always signed, at `1.0`, `1.0` and `100` without traits. The other traits can be unlocked and count toward prerequisites, but their effects (payouts, mission slots and time limits, factions) belong to systems not built yet, so they change nothing today. The crew effects of `H6`, `C1` and `C2` are described under [Crew](#crew).

## Crew

A pilot hires up to one crew member per class (Pilot, Navigator, Science, Engineer, Chef, Doctor, Gunner, Quartermaster, Comms Officer, Diplomat, Smuggler) from the hiring board of the station it is docked at. Crew are `CrewMember` rows (`ACTIVE` aboard the active ship, or `STANDBY` with no ship) and everything is in `src/config/crew.js`.

- **Berths.** Every active crew member takes a life support berth: `ship_attributes.crew_aboard` (`ShipAttributes` field 24, merged in eotha-contracts; the plan's draft said 20) counts them and the free berths are `floor(passenger_capacity) - crew_aboard - passengers_aboard`. That is what mission accept, the dev passenger count and the crew routes check, so LIFE_SUPPORT Tier 1 to 5 now has `3, 6, 12, 22, 50` berths (it had `2, 5, 10, 20, 50`). Most active crew by hull tier: `1, 2, 3, 5, 7` (`H6_FLEET_CAPTAIN` adds one).
- **Board.** Four candidates per station per 30-minute window, seeded by `SHA256("crew_board_v1" || stationId || window_30m || slotIndex)` (window as a big-endian u64, slot as one byte), so every pilot sees the same people and refreshing cannot reroll them. Slot 3 is the hub specialist (Adept or Master only). Rank odds are 65/30/5 % (Novice/Adept/Master); the home faction is `alpha` 30 %, `beta` 30 %, `gamma` 20 %, `independent` 20 %; the quirk is one of Q01-Q20 with weights summing to 1000. A candidate the pilot cannot hire is still listed, with the reasons.
- **Hiring terms.** Rank sets the signing bonus (500 / 1500 / 4000 cr, non-refundable), the wage share (5 / 8 / 12 % of every payout) and the standing needed with the faction governing the station hired at, as its signed docked receipt names it, whatever the candidate's own home faction (-499 / -149 / +450). An independent Free Port has no faction to earn standing with: the pilot counts as neutral (0) there, so a Novice and an Adept are always hireable and a Master asks only for that 0, which unlocks the independent Masters no faction standing could. Quirks move the wage share and bonus (and `C1_HARD_BARGAINER` takes 15 % off wages and 25 % off bonuses, `C2_SHORE_CONTACTS` adds 10 starting morale), and a quirk's effect is shown on the board before hiring.
- **Revenue share.** Every payout the pilot is credited from a signed claim (`POST /game/missions/complete`, `POST /game/cargo/sell`, `POST /game/charts/sell`, a `SELL` on `POST /game/npc/trade`, the credits of `POST /game/npc/rescue`) is split under the pilot's lock: each crew member with morale above zero, active or on Harbor Standby, takes `floor(gross x effective wage share)`, all together at most 50 %, scaled down in proportion when they would ask for more. Standby crew take a share but still count for no berth or class effect. The responses carry `grossCredits`, `crewShareCredits`, `netCredits` and `crewPayouts`; the pilot's balance rises by `netCredits`.
- **Effects today.** Class modifiers act on `ship_attributes` through `computeShipAttributes` and scale with morale (Inspired x1.15, Nominal x1, Disgruntled x0.6, Mutinous 0), including quirk adjustments. An Adept or Master Engineer may overdrive 1 or 2 selected installed components by one effective operation tier while Nominal or better; this adds no hull budget. Morale, seniority, promotions, shore leave and the assigned capability bits are active (below). Chef and Doctor apply meta-service recovery/cooldown overrides. The expansion classes (rank Novice / Adept / Master, scaled by morale like the rest) are: **Quartermaster**, `cargo_capacity_m3` +10 / 17 / 25 % and +8 / 14 / 20 % on the credits of an ore sale (`POST /game/cargo/sell`); **Comms Officer**, `comms_range_m` +25 / 40 / 60 % and `covert_exposure_mult` -12 / 22 / 35 %; **Diplomat**, +15 / 25 / 35 % on a positive reputation gain and -15 / 25 / 40 % on the harm to the rival faction of a detected covert completion; **Smuggler**, the clean covert bonus paid at 32 / 40 / 50 % of the reward instead of 25 %. Their customs effects are described under [Customs](#customs). A promoted captain's innate class signs only the ship attribute effects, so these perks are not applied for it. Retirement is described under [Retirement, succession and Legacy Doctrines](#retirement-succession-and-legacy-doctrines-phase-4); the faction quirks that act on morale, XP, reputation and shore leave are described below, and the customs text of the rest remains future work.
- **Abuse guards.** Dismiss and standby are refused while any mission is held, so the crew cannot be fired just before a payout. Engineer departure never blocks on the loadout: effective operation falls to stored tiers without changing or removing installed components or refunding credits. Hire, dismiss, standby and activate all run under the pilot's lock, so berths, the class slot and credits are never over-spent.

`CrewMember` and `CargoSale.crewShareCredits` (default `0`, so a replayed sale reports its own split) are additions only, so existing databases pick them up with `pnpm exec prisma db push`. `CrewMember.sourceCandidateId` (the board candidate the member was hired as; null on existing rows, which never match a candidate) is likewise a nullable addition with no unique constraint, so plain `db push` applies it; a hire checks it under the pilot's lock.

### Morale, seniority and crew capabilities (phase 3)

Morale bands are Inspired (`85..100`, x1.15), Nominal (`50..84`, x1), Disgruntled (`25..49`, x0.6), Mutinous (`1..24`, x0), and Resigned (`0`). Quirks modify these rules: for example Eager gives no Disgruntled bonus, Perfectionist needs 88 for Inspired, and Good-Natured gains an extra morale point and loses one fewer. Captain Shore Contacts scales morale decay by 0.75. The roster includes `moraleBand`, `moraleMult`, `unutilizedStreak`, `seniorityXp`, `unpaidArrearsCredits`, `pendingStipendCredits`, promotion terms and capability availability.

**Engineer Jury-Rig Grid (final phase-3 rule).** Overdrive is effective operation, never a persisted upgrade or general hull subsystem budget. An Engineer's `juryRig` roster entry reports `selectedComponentTypes`, rank `slots` (Novice 0, Adept 1, Master 2), and `active`. Configure unique selections while verifiably docked using `/game/crew/jury-rig`; only **ENGINES, ENERGY, RADAR, SHIELDS** qualify. HULL, LIFE_SUPPORT, CARGO and all other categories are excluded. Selected installed T1..T4 components derive signed attributes at `min(storedTier + 1, 5)`; T0 means no component exists and is refused with `COMPONENT_NOT_INSTALLED`, while new T5 selections are refused as pointless. A later normal paid upgrade to T5 remains capped at T5, never T6. Stored tiers, health, upgrade prices and hull subsystem accounting remain unchanged. The default empty selection preserves existing ships' behavior. Effective morale below 50 (the stored morale, shifted by [Flying Colors](#crew-loyalty-factions-stage-f6)) or standby immediately disables overdrive but retains the Engineer's selection; reactivation/recovery restores it. Departure removes that Engineer's effects with **no loadout block, component removal, refund or persisted downgrade**, including legacy over-budget loadouts. Existing outstanding-mission dismiss/standby refusals remain in place.

Every unique mission completion, ore sale, chart sale and rescue paid in credits evaluates utilization for active crew. Paid utilized crew gain 4 morale (up to 100, not the rested cap), reset their idle streak, and on missions earn the Captain's XP as Seniority XP (with quirk XP multipliers). Unused crew lose 6 morale per settlement after two grace settlements; Lazy and Ambitious adjust the grace/decay. Predicates are in `src/config/crew-morale.js`: Pilot distance >=1 hex; Navigator >=2 hexes/covert mission/system chart; Science research or charting mission/chart sale; Engineer gather/ore/rescue/at least 80% subsystem use; Chef passengers/at least two active crew; Doctor passengers/covert; Gunner armed gather/ore; Quartermaster gather/ore; Comms Officer covert mission; Diplomat passage or a mission with a nonzero reputation change; Smuggler covert or `gamma` mission. Security, nebula and enforcement clauses cannot be evaluated without signed world data. Standby crew receive wages but no utilization or Seniority XP.

**Faction quirks (milestone 5A).** Four faction and core quirks now act on morale, Seniority XP, reputation and shore leave. A crew member's `homeFactionId` is a faction key or `independent`; a mission is *for* the sponsor named by its offer's `faction_id` (none when it is tied to no faction, see [Late completion, abandon and reputation](#late-completion-abandon-and-reputation)), and a covert mission is *against* the faction named by its `opposed_faction_id`. The governing faction of a dock is the `controllingFactionId` of its signed docked receipt (`''` is an independent system, the home space of `independent` crew). The mission completion response lists the quirk's effect as `quirkEffects` on the member's `crew_morale` entry.

- **`LOYALIST` (Faction Loyalist).** On a mission *for* its home faction a paid, utilized Loyalist gains 6 morale instead of 4, earns 40 % more Seniority XP, and an active working Loyalist (morale above 0) adds 10 % to the sponsor reputation gain the mission awards, together with a Diplomat's bonus (additive, and several Loyalists do not stack). On a covert mission *against* its home faction it loses 12 morale at completion, used or not, in place of the +4, and earns no extra XP or reputation. While such a mission is held its capabilities and resistances are signed off in `ship_attributes` (the loadout, roster and every reissued token), and they return when the mission is completed or abandoned. Abandoning a mission sponsored by its home faction costs it 8 morale, whether or not the pilot is docked. Its listed "+10% class modifiers" and "double leak risk" are not enforced: the latter waits for the customs stage.
- **`HOME_BOUND` (Home-Bound).** Shore leave at a dock governed by its home faction restores 25 morale at a station and 12 at an outpost, up to a rested cap of 86 (a Master Chef's 90 still applies); at any other dock it restores 8 and 2 up to the usual cap, and the flight leg that ends at such a dock counts 20 % longer towards fatigue. Every signed dock is still a station (see the shore-leave ruling above), so the outpost figures are dormant until receipts name dock kinds.
- **`PERFECTIONIST` (Perfectionist).** A mission completion that missed the speed bonus costs 8 morale, in addition to the usual settlement. The bonus is earned when the claim paid more than the offer's `reward_credits` (the signal that already doubles as the captain's speed-bonus XP); a clean covert mission's signed clandestine bonus is not counted towards it. A late completion paid less than the offer has missed it. A convoy escort or a survivor passage has no speed bonus, so only a late one (paid less than the offer) counts as missed. Ore and chart sales are unaffected. Abandoning any mission also costs a working Perfectionist 8 morale.
- **`BY_THE_BOOK` (By-the-Book).** Accepting a covert contract (`POST /game/missions/accept`) costs every working By-the-Book crew member aboard 8 morale after the dock is applied; the accept response lists them as `crew_morale`. Overt contracts and refused accepts cost nothing.

The customs terms of the faction quirks that are not a flat share of the inspection odds (the high-security discount of `BY_THE_BOOK`, the high-security penalty of `SYNDICATE_TIES`, the Gunner terms) cannot be signed into a ship attribute and remain dormant; the rest act through `customs_evasion_mult` and `bribe_cost_mult` (see [Customs](#customs)).

`POST /game/missions/complete`, `POST /game/cargo/sell` and `POST /game/charts/sell` accept optional `deferCrewPay: true`: the pilot receives all gross credits, each unpaid cut is added to that member's arrears and costs 25 morale. Utilized deferred crew get no +4. An optional signed `dockedReceipt` on those routes also consumes that dock, after settlement, so a flight that just paid out incurs no flight stipend. Invalid receipts are refused before settlement. Replays do not pay, change morale or consume another dock again.

- **`POST /game/crew/promote`**: `{ crewId, dockedReceipt, stationId? }`, same signed port proof as hiring. Novice -> Adept requires 1,500 cumulative Seniority XP and 800 cr; Adept -> Master requires 5,000 XP and 2,500 cr (quirks adjust fees). Wage share becomes 800/1200 bp. Mutinous or Resigned crew refuse, and Masters cannot promote again. XP is not spent. Standby members may train too. The response includes `crew`, `credits`, `feeCredits`, `ship_attributes` and the updated token.
- **`POST /game/crew/pay-arrears`**: `{ crewId? }` pays one member or the eligible active/standby roster atomically, clears debt, restores 15 morale up to the rested cap, and returns `paid`, `paidCredits`, `credits` and updated attributes/token. Normally no receipt is needed. A morale-zero member instead requires a **new** signed `dockedReceipt` (and optional matching `stationId`) and costs **2x unpaid arrears** to stay. Without a new receipt, bulk payment still pays non-resigned members and lists morale-zero members under `skipped` with `resignation_requires_new_dock`; requesting a specific resigned `crewId` without one returns `409`. Ordinary payout morale gains cannot reverse resignation. No debt returns `409 no_arrears`; insufficient credits returns `402` with no partial payment.
- **`POST /game/crew/shore-leave`**: `{ dockedReceipt, stationId?, payResignedArrears?: boolean }`. A fresh signed receipt must belong to this pilot and match an optional station id. Mission acceptance/abandonment also consume their verified dock receipts, and hiring/activation settle the previous leg against the old crew **before** the new member boards. These routes report applied `docking` outcomes, including fatigue and pending resignation. Each signed `dockedAtMs` consumes flight/recovery once; renewing the nonce/issue time cannot repeat those effects. Explicit shore leave may still resolve pending active/standby resignations at the already-consumed current dock, without repeating flight or recovery. The first receipt establishes the baseline. **Current captain ruling (A+C): every signed dock is treated as a station; flight runs from the last signed undock (`POST /game/ship/undock`, `lastCrewUndockedAtMs`) to the signed dock, so station dwell no longer counts; when no undock after the previous dock was relayed, the time between consecutive dock receipts (dwell/offline time included) stands in for it. Either way it is capped at two hours per leg; resignation departures happen only on explicit shore leave.** An authoritative station/outpost distinction requires a future protocol change; an unsigned client dock kind is never accepted.

Cumulative flight beyond 45 minutes costs 5 morale per completed 15-minute excess interval (60 minutes: one interval; 90: three). Station leave restores 15 morale up to 80 and resets accumulated flight, with a **15-minute per-station cooldown**. Visiting B does not bypass A's cooldown; a dock still advances the flight baseline when recovery is cooling down. Inspired morale is never lowered to the rested cap. An active Nominal-or-better Master Chef raises the cap to 90. Outpost +5/half-accumulator and Adept Chef +15/reset rules are implemented as pure policy, but intentionally unreachable until receipts identify dock kinds. Standby crew neither fatigue nor receive ordinary ship leave recovery, but their pending resignations are settled by explicit shore leave. Morale-zero members cannot activate until rescued, earn no wages/arrears, and cannot be revived by ordinary utilization or station recovery.

A counted flight **over** 60 minutes with no payouts settled assesses a 40/80/150 cr stipend per working active Novice/Adept/Master. Fatigue is applied first. Affordable stipends are paid for members who stay; otherwise the stipend becomes arrears and costs 25 morale. If fatigue exhausts a member on an implicit dock, the member remains aboard at zero efficiency with `resignationPending: true`, and any flight stipend is held as `pendingStipendCredits` rather than charged before the captain can choose. Implicit docks never delete resigned members or heal their morale. Explicit shore leave settles active **and standby** zero-morale members: they leave unless `payResignedArrears: true` authorizes an affordable rescue. Rescuing settles any pending stipend and costs 2x unpaid arrears; a failed/declined rescue charges no stipend to a departing member. Rescue grants exactly one +15 morale gain (quirks still apply), not another station +15, using the current post-fatigue crew for the rested cap. The literal 2x debt formula is zero for zero arrears. Repeating the same receipt cannot repeat a rescue or recovery.

Payouts persist `lastCrewPayoutAtMs`; a timestamp strictly after the preceding signed dock and at/before the current signed dock waives that leg's stipend. A payout supplied together with the current dock also waives it. The old boolean remains only for additive deployment compatibility and is no longer authoritative. A payout made while still docked at the departure station is not separated from an in-flight one; this timestamp rule keeps the consecutive dock-receipt approximation even though flight itself now runs from the signed undock.

The shore response includes updated crew, credits, token and a `docking` breakdown (`applied`, capped `flightMs`, raw `receiptGapMs`, `recovery`, member effects and `departed` ids). An old/same dock with no pending resignations returns `applied: false`. At 2 hours the bounded flight contributes five fatigue intervals, regardless of how much longer the signed receipt gap was.

An active Nominal-or-better Doctor shortens newly started completion cooldowns by 20/35/50% for Novice/Adept/Master. Already-running cooldowns never shorten, and a stored completion time still works for pre-phase-3 rows.

`ShipAttributes.ion_fog_shield_resist`, `node_interference_resist` and `crew_capability_flags` use the **merged contracts fields 25, 26, 27** (not the plan draft's colliding 24..26), and `covert_exposure_mult` field 28 (the Comms Officer's cut, `1.0` without one). Only the assigned bits are signed: Hot Cast-Off `0x01`, Cold Drift `0x02`, Coarse Grade Reveal `0x04`, Harmonic Auto-Trim `0x40`, Belt Clearance `0x80`; the contracts also assign Transponder Spoof `0x08` and Stealth Floor `0x10`, which no class signs while customs is dormant, and `0x20` is unassigned. Rank unlocks them, but all require morale >=50. Resistances are clamped to `0..1`; crew-less ships sign zeros. Engine enforcement is separate work and consumes only signed attributes.

**FLAKY departure:** rolled once per departure on the engine's signed undock (`POST /game/ship/undock` below, or the [ship state report](#ship-state-and-session-resume-private) within 15 minutes of the cast-off), whether or not a mission was taken, and no longer at mission acceptance. Active Q12 crew below 85 morale roll a 10% departure chance, deterministically seeded by SHA-256 of the UTF-8 concatenation `flaky_undock_v1 + crewId + stationEntityId + decimal floor(undockedAtMs / 900000)`. The first four digest bytes, unsigned big-endian, divided by 2^32, are compared with 0.10. Retrying/reconnecting within the window cannot reroll; departures persist in the same transaction and the response token loses their attributes. Shore leave itself never rolls. No unsigned departure notification is trusted: a departure whose receipt neither the client nor the engine delivers within 15 minutes is not rolled, which a later check that an undocked ship has settled its last departure would have to close.

- **`POST /game/ship/undock`**: `{ undockReceipt: { pilotId, stationEntityId, systemH3, dockedAtMs, undockedAtMs, nonce, controllingFactionId?, signature } }`, the engine's `UndockReceipt` as proto-JSON, relayed by the client when the `ServerFrame` carrying it arrives. The engine delivers the same receipt in its [ship state report](#ship-state-and-session-resume-private), and whichever arrives first applies it. `pilotId` must be the token's `sub` and the signature must verify against the claim key (`403 undock_receipt_invalid`; `503 CLAIM_KEY_NOT_CONFIGURED`). A new receipt must be fresh (`dockedAtMs <= undockedAtMs`, no more than `UNDOCK_RECEIPT_MAX_SKEW_MS` (5 s) in the future and no more than `UNDOCK_RECEIPT_TTL_MS` (15 min) old: `403 undock_receipt_expired`). Under the pilot's lock it rolls the FLAKY departure for the active crew, records `lastCrewUndockedAtMs` (never moving it back) and an `UndockRecord` keyed `(playerId, nonce)`. A receipt is single-use: a repeat of an applied one, even after its window has passed, answers `200` with the first result and `replayed: true` and rolls, charges and changes nothing. Returns `{ undocked_at_ms, departed_crew, replayed, token }`, the token without the departed crew's attributes.

The schema additions below are in the baseline migration; see [Database migrations](#database-migrations) for building a database with `pnpm exec prisma migrate deploy` and for baselining one built by `db push`. They are `Spaceship.flightMsSinceLeave` (default 0), `lastLeaveStationId`/`lastLeaveAt` (nullable), `lastCrewDockedAtMs`/`lastCrewPayoutAtMs` (nullable), legacy `crewPayoutSinceDock` (default false), `CrewMember.pendingStipendCredits` (default 0), `CrewMember.juryRigComponentTypes` (JSON, default `[]`), and the per-ship/station `CrewShoreLeave` cooldown table. They preserve existing rows. Standby/dismiss during an outstanding mission still return the phase-2 `409`; replacing that refusal with a morale cost awaits a separate decision.

### Crew loyalty (Factions stage F6)

Every candidate and `CrewMember` carries an integer loyalty `{ alpha, beta, gamma }` in `0..100` (`CrewMember.loyaltyAlpha/Beta/Gamma`, default 50 = neutral, so rows that predate it are neutral; added by the `20261103000000_crew_loyalty` migration). The API sends the exact integers (`loyalty` on board candidates and on every crew view); showing them only as qualitative bands is the client's job. The constants are in `src/config/crew.js`.

- **Seeding.** A candidate's loyalty is rolled, per facet and deterministically from its board seed, in the range of the faction governing the station that offers it (`CREW_LOYALTY_{ALPHA,BETA,GAMMA,INDEPENDENT}_ORIGIN`): an Aegis (alpha) station's recruits lean alpha `50..100`, beta `0..49`, gamma `40..60`; Freehold (beta) the mirror; Syndicate (gamma) alpha and beta `35..65`, gamma `55..95`; a Free Port's alpha and beta fall in `25..75` with `|alpha + beta - 100| <= 30`, gamma `40..60`. The governing faction is the one the engine signs into the docked receipt (`controllingFactionId`, derived from the station's system cell, so a fixed property of the station): the board, the hire and every pilot see the same candidate, and it is not part of the candidate id. `POST /game/crew/hire` stores the candidate's loyalty on the new member. `homeFactionId` is still rolled from its own weights.
- **Berth tension.** For the crew aboard (`ACTIVE`, not held by customs; crew on Harbor Standby are lodged ashore and never counted) the ideological distance of a pair is `T_ij = (|alpha_i - alpha_j| + |beta_i - beta_j|) / 2` and the berth's tension `T` the mean over every pair (needs two aboard). At `T >= 55` the mess hall turns sour: each working member aboard loses 3 morale per mission completed (1 with a Nominal-or-better Chef or Doctor aboard), reported as `berthFriction { averageTension, moraleLoss, mitigated }` on that member's `crew_morale` entry. Below `T < 25` the crew pulls together: each gains 2 morale per mission (`berthCohesion { averageTension, moraleGain }`) and a clean covert mission's clandestine bonus is paid 5 % higher (on top of a Smuggler's rate). Two crew who both hold the neutral default are cohesive. Both apply on `POST /game/missions/complete` only, through the usual morale rules (the quirk and captain trait scaling of a gain or a loss). `GET /game/crew` and every crew route that re-signs the token answer `berth { state: FRICTION | COHESION | NEUTRAL, averageTension (one decimal, null below two aboard), crewCount, moraleHit, moraleRecovery, clandestineBonus, chefOrDoctorAboard }`.
- **Partisan morale.** A settled mission, and a customs seizure that fails one, moves each working crew member aboard's morale by `clamp(round(sum_f sign(dR_f) * w * (L_f - 50) / 50), -20, +15)` over the factions whose standing it changed (`w` 6.0 for a gain, 9.0 for a loss; a covert mission completed undetected halves the sum before it is rounded). A mission counts the sponsor's reputation change and, for a detected covert run, the rival's harm; a seizure the sponsor's and the governing faction's losses. It is a gain or a loss like any other, and is reported as `partisanMoraleDelta` on the member's `crew_morale` entry.
- **Flying Colors.** While the pilot flies faction F's colors (`POST /game/factions/colors`), crew aboard with loyalty to F of 65 or more act at +10 morale and those at 30 or less at -10 (held to `1..100`, a resigned member untouched). It is read, never stored: the roster reports `morale` (stored), `effectiveMorale` and `colors { factionId, moraleShift }`, and the morale band, class multiplier, capabilities and customs leak follow the effective morale, so the token's `ship_attributes` change when the colors do and stopping the colors lifts it. The colors route lists the members shifted as `crew_morale`.

### Crew luck (graded expeditions)

Every candidate and `CrewMember` carries an integer base luck in `1..100` (`CrewMember.luck`, default 50 = average; added by the `20261130000000_graded_expeditions` migration). Luck belongs to the crew member, never to the ship: `ship_attributes` carries none. The constants are in `src/config/crew.js`.

- **Rolling.** A candidate's luck is `50 + up - down`, two draws of `0..8` taken deterministically from its board seed (`rollLuck`, facets `luck_up` and `luck_down`), so it lies in `42..58` and most candidates sit within 3 points of 50. Like the rest of the candidate it is the same for every pilot and cannot be rerolled; the hire stores it. Crew hired before luck existed are seeded once by the migration, with the same spread, from their id; a database that already had the column (`prisma db push`) keeps its values, which are 50.
- **Quirks.** Four quirks move luck a little on a planetary expedition (the `luck` of a quirk in `QUIRKS`, shown in its `summary` and as `quirk.modifiers.luck`): Cool-Headed (Q04) `+2`, Charming (Q13) `+3`, Rusty (Q07) `-2` and Nervous Tell (Q08) `-3`. The stored luck and the luck the crew manifest signs are the base value; the engine applies the quirk's points from the member's quirk id during the expedition, as it does every other quirk effect on a check, so these four values are the ones it uses.
- **Views.** A board candidate and every crew view carry `luck` (the base); the quirk's points are its `quirk.modifiers.luck`.

### Planetary expeditions (schema, claim verifier, crew manifest and settlement)

The planetary away-team work so far: the schema, the claim verifier, the signed crew manifest of an expedition start, the settle route and what it records, the lander component, its guest and Tier 1 hull gate and the station stock profile. Station initiator missions are not built yet.

**Graded outcomes (eotha-contracts 1.22.0).** The engine grades what an expedition action earns by its roll, the crew's experience and their luck: a critical success adds credits, captain XP and the haul's volume and value (never its grade), a near miss salvages a quarter of the credits, and better crew soften a failure. All of it reaches this service in the fields the claim already had (`rewardCredits`, `captainXp`, `recoveredLots`, the crew states), so the `EOTHA_AWAY_TEAM_CLAIM_V1` layout and the settlement arithmetic are unchanged. The bounds below already hold a graded total, and none ties a reward to the outcome tier: a failed expedition (tier 4 or 5) that carries salvaged credits is paid like any other. What this service adds is who the crew are: their luck (above) and the signed crew manifest.

**Planetary Lander (`LANDER`, `src/config/components.js`).** An optional ship component (Tier 0 unequipped, the default for every ship, so existing ships need no migration) that carries the away team. It has three tiers (`maxTierOf`): Tier 1 to 3 sign `lander_capacity` `2, 4, 6` and `lander_tier` `1..3` (`ShipAttributes` fields 31 and 32, eotha-contracts 1.11.0); an absent, Tier 0 or invalid lander (including a stored tier above 3) signs `0` for both, which the engine reads as no lander. Capacity is structural: it does not scale with quality or health. Its tier points count against the hull budget like any other subsystem. It is bought at its own prices, 500 / 2000 / 6000 credits to reach Tier 1 / 2 / 3 (`LANDER_TIER_UPGRADE_COST`). `POST /ship/upgrade` refuses a target above Tier 3 with `400 tier_above_component_max` (`maxTier: 3`) before anything is charged. `POST /ship/upgrade` refuses a lander for guests and for ships whose `HULL` is below Tier 2 with `403 lander_restricted_guest_or_t1`, before anything is charged. `POST /ship/upgrade` also enforces the dock's lander stock (`landerStock` in `src/lib/outfitting-station.js`, read through the `stationServices` seam: `dockableKind`, `wealth`, `isMajorShipyard`): a mining or research dock fits up to Tier 2, a trading dock Tier 1, a colony (which includes a faction citadel) or a major shipyard Tier 3, and only a thriving trading dock in independent space (a wealthy free port) stocks `ARTISAN` landers (2.5x). A dock that stocks neither refuses with `403 lander_tier_not_stocked` (`maxTier`) or `403 lander_quality_not_stocked`, before anything is charged. The kind and wealth are the ones the docked receipt signs; no dock is a major shipyard yet (the receipt does not say so), and a dock whose receipt signs no known kind sells no lander (`403 lander_not_stocked`), since `requireKnownDockableKind` is on.

**Schema.** `CrewMember.traumaUntil` / `traumaType` (nullable: severe medical trauma incapacitates a member until then, never removes them) and the `ExpeditionRecord` table (one row per settled claim, replay key `nonceHex`, `onDelete: Cascade` from the player). Additions only; `prisma/migrations/20261110000000_expeditions/migration.sql` is the same change as idempotent SQL. Graded expeditions add `CrewMember.luck`, an index on `ExpeditionRecord(playerId, completedAt)`, the `ExpeditionRefusal` table (one row per authentic claim refused for good: `nonceHex` unique, `problem`, `completedAt`) and the `DepartedCrew` table (one row per crew member permanently removed: `crewId`, `playerId`) in `prisma/migrations/20261130000000_graded_expeditions/migration.sql`, again additions only and idempotent.

**Crew manifest (`POST /game/expeditions/crew-manifest`, `src/lib/crew-manifest.js`).** The session token carries no away-team roster (its `combat` claim names crew only as order carriers, see [Combat claims](#combat-claims)), so before a landing the client asks for a manifest and presents it to the engine in `ClientFrame.crew_manifest` with `CLIENT_INTENT_INITIATE_EXPEDITION` (eotha-contracts 1.22.0 `AwayCrewManifest`). No body. Read under the pilot's lock and signed fresh on every call; nothing is stored. Returns `{ manifest }` with the proto's field names in snake_case and bytes as base64, like a voucher:

- `crew`: the crew aboard the pilot's active ship who are fit to land, in hire order, each `{ crew_id, class_id, rank_id, quirk_id, morale, seniority_xp, luck }`. Fit means `ACTIVE` aboard, not incapacitated by trauma (`traumaUntil` in the future) and not held by customs; crew on Harbor Standby are never listed, and a resigned member (morale 0) still is, at morale 0. `morale` is the morale the member acts at (the Flying Colors shift included) and `luck` the base luck. A pilot with nobody fit gets a signed manifest with an empty `crew`.
- `captain_level` (1 to 10), `pilot_id` (the token's `sub`) and `ship_id` (the active ship, the `ship_id` of `GET /ship/loadout` and of the session token, see [Authentication model](#authentication-model)).
- `issued_at_ms`, `expires_at_ms` (five minutes on, `CREW_MANIFEST_LIFETIME_MS`, the longest the contract allows) and `nonce` (16 random bytes: the engine lands one expedition per nonce, so the client asks again for each landing).
- `last_claim_nonce`: the 16 nonce bytes of the last expedition result recorded for the pilot (see **Recorded results** below), `""` when there is none. The engine refuses a manifest that does not state the claim nonce of the last expedition it ran for the pilot, so crew cannot land again before this service has that result.
- `issuer_key_id` and `signature`: Ed25519 over the `EOTHA_AWAY_CREW_MANIFEST_V1` layout (27 byte domain; the layout and fixed vectors are in eotha-contracts `expedition.proto` and `scripts/check-away-crew-manifest-vector.js`, and `tests/crew-manifest.test.js` holds the service to those vectors). The key is the voucher key (`INTEL_VOUCHER_PRIVATE_KEY_FILE`, id `INTEL_VOUCHER_KEY_ID`), never the login or claim key: the engine already holds its public half in the voucher key ring (`RTSE_INTEL_VOUCHER_KEY_RING_B64`), so manifests need no new key to provision, and each record is signed under its own domain, so neither signature verifies as the other. Without the key the route answers `503 crew_manifest_key_not_configured`.

The engine refuses a manifest issued less than 5 s after the pilot's last expedition ended (`completed_at_ms` of its claim; the contract's clock skew allowance, applied strictly), so this service signs none before then: `409 crew_manifest_too_soon` with `not_before_ms` and `retry_after_ms` (`CREW_MANIFEST_CLOCK_SKEW_MS`). The client waits that long and asks again. A manifest is a snapshot: the roster checks of the settle route still apply to the claim that comes back.

**Claim verifier (`src/lib/expedition.js`).** An `AwayTeamClaim` arrives as camelCase proto-JSON (`nonce` and `signature` base64, a default value may be omitted). `normalizeAwayTeamClaim` reads its signed fields strictly, `awayTeamClaimIsAuthentic` checks the Ed25519 signature over them whatever they hold, and `awayTeamClaimProblem` names the first field out of bounds of an authentic claim. The signature is over the `EOTHA_AWAY_TEAM_CLAIM_V1` payload (24 byte domain; the layout and fixed vectors are in eotha-contracts `expedition.proto` and `scripts/check-away-team-claim-vector.js`). Recovered lots use the cargo lot layout, provenance included. The signature check never throws and never falls back to another domain. `class_id`/`rank_id` of a crew state are display only and not signed. Bounds (`src/config/expedition.js`): outcome tier 1 to 5; one to 8 distinct crew members; morale delta within +-100; `traumaType` set exactly when `sufferedTrauma`; at most 32 lots with grade 1 to 5, `unitsMilli >= 1`, `purityBp <= 10000`, a `resourceType` of at most 32 bytes and an `originFactionId` that is empty, one of the three factions or `independent` (a recovered lot is stowed as cargo, so it is held to a stored lot's bounds); reputation deltas within +-2000; `completedAtMs` a uint64.

**Settlement (`POST /game/expeditions/settle`, `src/routes/game/expeditions.js`).** Takes `{ claim }`, the engine's `AwayTeamClaim` as camelCase proto-JSON (a crew state's `classId`/`rankId` are display only). The claim is read from its signed fields alone, strictly (`normalizeAwayTeamClaim`: each must have exactly the JSON type and integer width the layout signs, an absent one reads as its default, and anything the layout does not sign is dropped), so nothing a client adds to or respells in the relayed JSON decides what happens to it. `claim.pilotId` must be the token's `sub` and the signature must verify against the claim key: a claim that is not authentic in that sense is `403 away_team_claim_invalid`, or the usual schema `400` when the body is not even the shape of a claim (`503 CLAIM_KEY_NOT_CONFIGURED` without the key). A `completedAtMs` more than `EXPEDITION_MAX_FUTURE_SKEW_MS` (60 s) ahead is `400 away_team_claim_from_future`. An authentic claim with a signed field outside the bounds above, or a `rewardCredits` above the 32-bit credit cap, can never be settled: `409 away_team_claim_unsettleable` with `problem` naming the first such field (see **Recorded results**). Everything below happens in one transaction under the pilot's lock (`lockActiveShip`), so a refusal changes nothing and the claim stays redeemable:

- **Replay.** The claim is applied once per nonce (`ExpeditionRecord.nonceHex`). A repeat is refused `409 away_team_claim_replayed` with the first settlement's figures and `replayed: true`, and changes nothing.
- **Once per site.** A pilot is paid for a site (`systemH3`, `planetId`, `siteNodeH3`) once, whatever the outcome tier of that landing. Another claim for it, under a new nonce, can never be settled: `409 away_team_claim_unsettleable`, recorded in `ExpeditionRefusal` with nothing applied (no credits, XP, cargo, standing or crew effects). This is judged before the roster, hold and balance checks. A claim refused for good does not use a site up. Expeditions settled before this rule count as having landed their site, repeats included.
- **Credits.** The away team (the claim's crew states, at morale above 0) takes its effective wage shares of `rewardCredits`, rounded down, together at most `MAX_TOTAL_WAGE_BP` and each at least `MIN_CREW_WAGE_BP` (`deductCrewRevenueShare`, as a mission payout); the pilot is credited the rest. A balance that would pass the 32-bit cap is `409 credit_overflow`.
- **Captain.** `captainXp` goes to the captain, raised by its XP doctrines like a mission's. It is not a completed mission.
- **Crew.** Each deployed member's morale moves by the signed `moraleDelta` (held to `0..100`; a resigned member at 0 is not lifted) and its `seniorityXp` by `seniorityXpEarned`. A member who `sufferedTrauma` gets `traumaType` and `traumaUntil = now + 45 minutes` (`EXPEDITION_TRAUMA_DURATION_MS`).
- **Roster.** The engine knows who is aboard and fit only from a crew manifest, which a client may not send yet and which is a snapshot from before the landing, so the route checks: a claim naming anyone who is not active crew of the pilot's ship (standby, another pilot's, unknown) is `409 away_team_crew_not_aboard`, and one naming a member whose `traumaUntil` is still in the future is `409 away_team_crew_traumatized`; both list `crew_ids` and change nothing. The exception is a member permanently removed from the pilot's roster (dismissed, left at undock, resigned at shore leave, gone at a captain's retirement; `DepartedCrew`): the claim settles and is recorded, with every other effect and the rewards applied to the members who remain, while that member's morale, seniority XP, trauma and wage share are discarded. A removal made before the `20261130000000_graded_expeditions` migration left no `DepartedCrew` row and is treated as unknown.
- **Crew list.** `GET /game/crew` (and every other crew view) shows `traumaUntil` (ISO) and `traumaType` while a member is still recovering, and both `null` once `traumaUntil` has passed or when they were never hurt.
- **Treatment (`POST /game/crew/treat-trauma`, `src/routes/game/crew.js`, `src/lib/infirmary.js`).** `{ crewId, dockedReceipt, stationId? }`, the same signed docking proof as hiring, at a dock with an infirmary: a colony, research or trading dock (`409 station_has_no_infirmary` for a mining dock, and for a dock whose receipt signs no known kind, since `stationServices.requireKnownDockableKind` is on). The patient must be active crew of the pilot's ship and still traumatized (`409 crew_not_traumatized`). It charges a fee by the patient's rank, 250 Novice, 500 Adept, 1000 Master (`TRAUMA_TREATMENT_FEE_CREDITS`), waived when an active Doctor of Adept rank or higher who is not detained by customs or traumatized is aboard; `402 insufficient_credits` with `requiredCredits` changes nothing. It clears `traumaUntil` and `traumaType` at once and lifts morale to at least 50 (`TRAUMA_TREATED_MORALE_FLOOR`; a resigned member at 0 stays at 0). Returns `crew`, `credits`, `feeCredits` and the updated token.
- **Cargo.** The recovered lots are appended in place to the pilot's current `CargoLease` (generation 1 is created when there is none). The lease is not replaced, so a connected engine session is not fenced out. Over `CARGO_MAX_LOTS` in all is `409 cargo_hold_full`.
- **Standing.** The claim signs reputation deltas but no faction, so they apply only to an expedition flown for a mission the pilot still holds (`missionId` names it): the sponsor is the mission offer's faction and the rival its `opposed_faction_id`, moved together through the ledger with reason `EXPEDITION_SETTLED`. A mission tied to no faction has no sponsor, so its sponsor delta moves nothing and is recorded as 0. A free-roam claim (empty `missionId`), one for a mission no longer held, or one for a mission tied to no faction with no rival moves no standing (`reputation: null`). The mission itself stays held.
- **Record.** One `ExpeditionRecord` row keeps the claim's gross, the crew share, the net, the XP the captain was awarded and the signed deltas.

Returns `{ expedition_id, outcome_tier, gross_credits, crew_share_credits, net_credits, captain_xp, settled_at, credits, crew_payouts, xp_awarded, captain_level, crew, reputation, recovered_lots, lots, recorded, replayed, token }`, the token carrying the crew and standings as they now stand.

**Recorded results (`src/lib/expedition-results.js`).** The crew manifest states the pilot's last recorded expedition result, so which claims are recorded matters: it is what stops a client holding a claim back and landing crew this service has not yet updated from it. Every answer about an authentic claim says which it was in `recorded`.

| Claim | Answer | Recorded, nonce consumed |
|---|---|---|
| Not authentic: forged, tampered, signed by another key, for another pilot, or with a signed field of the wrong JSON type | `403 away_team_claim_invalid` or schema `400` | No |
| Authentic and settled | `200` | Yes (`ExpeditionRecord`) |
| Authentic, repeated | `409 away_team_claim_replayed` or `409 away_team_claim_unsettleable`, with the first answer and `replayed: true` | Already |
| Authentic, never settleable: a signed field out of bounds, `rewardCredits` above the credit cap, or a site the pilot already has a settled expedition at | `409 away_team_claim_unsettleable` | Yes (`ExpeditionRefusal`), with nothing applied |
| Authentic, refused for a reason that is transient or that the client can induce: dated ahead of this clock (`400 away_team_claim_from_future`), crew not aboard (and not permanently removed) or still traumatized, a full hold, a balance at the cap (`409`) | as listed, `recorded: false` | No: the claim can be relayed again |

A refused result counts: an authentic claim this service will never settle is still recorded as an expedition result, so a pilot is never stuck behind it, and its nonce is consumed, so it is never settled later. Only a refusal the client cannot undo is recorded that way: one that depends on the signed claim alone, or on a site already settled. One the client can bring about (standing a hurt member down before relaying the claim, filling the hold) records nothing, so the claim's crew effects are never skipped by refusing it; the claim stays redeemable, and until it is settled the manifest keeps stating the result before it, which the engine refuses while it still holds that expedition. The last result is the recorded one with the latest `completedAt`, the engine's own end time, so an older claim relayed late settles without replacing a newer result, and a repeat replaces nothing. A claim dated ahead of this clock is never recorded, whatever else is wrong with it, so a recorded end time is at most 60 s ahead.

## Meteoroids and comets

The meta-service half of the meteoroid and comet feature (eotha-contracts 1.21.0). The engine seeds the bodies, gates extraction and prices sales; this service fits the ships and keeps the hold.

- **Harvester (`HARVESTER`).** Every ship carries one: it is essential (never below Tier 1) and part of the default loadout, with Tiers 1 to 5 at the flat `TIER_UPGRADE_COST`. It signs `ship_attributes.harvester_tier`; Tier 2 and up distils a comet's cryogenic liquids. It sets no extraction rate or tuning window.
- **Hull budgets** are 7, 11, 19, 28 and 37 points for hull Tiers 1 to 5, one more at every tier than before the harvester, so a ship that fitted its budget still does.
- **Existing ships** get Tier 1 free, from the `20261128000000_harvester_component` migration and, for a database kept up with `db push` (which runs no data migration), the first time a game route locks the ship.
- **Liquid storage.** `CARGO` signs its tier as `ship_attributes.cargo_tier`; Tier 2 and up has tanks for the liquids (`WATER`, `LIQUID_OXYGEN`, `LIQUID_HYDROGEN`: the `COMET_VOLATILE` commodities). `POST /ship/upgrade` refuses to take `CARGO` below Tier 2 while the stored hold has any aboard (`400 refusal_cargo_liquids_aboard`). The outfitter refuses every tier downgrade anyway; with no liquids aboard it answers that ordinary refusal.
- **Prices.** Base prices come only from eotha-contracts' `commodities.json`, vendored as `src/lib/contracts/commodities.json`.
- **Outfitting stock.** A dock sells `HARVESTER` upgrades only as its signed [outfitting catalog](#docked-upgrades) stocks them, like any other component; the engine stocks it with `CARGO`'s availability.
- **Harbour intel.** A drifting body item (`INTEL_CATEGORY_DRIFTING_BODY`) is gathered like any other [Station Intel](#station-intel) item, and its voucher marks the body for the engine.

## Station Intel

The meta-service half of the unified Station Intel and Mission Pool (eotha-contracts 1.14.0 `common/v1/intel.proto`; the resource deposit category is 1.19.0, the drifting body category 1.21.0 and the pirate warning and raider hideout categories 1.29.0). The engine builds and signs each dock's pool, 8, 10 or 12 items per dock per hour, plus, where there is one, a free drifting body call-out, a free pirate warning and a paid raider hideout; this service decides who may gather what, charges for it and remembers what was gathered. The engine has no HTTP server, so this service never calls it: the client fetches the pool over the game connection (`ClientFrame.intel_pool_request`, answered in `ServerFrame.intel_pool_response`) and relays the one signed item it wants to `POST /game/intel/gather`.

- **The pool.** `hour_epoch` is `floor(ms / 3 600 000)`. The pool is the engine's view and the client's to hold: every item signed, the free items (the 2 ambient ones and any appended free item) open, every paid item redacted. `GET /game/intel/pool` returns only the pilot's side: clearance, budget, what they gathered this hour, the vouchers they hold and the dock's sightings.
- **The relayed item.** A gather carries the engine-signed `IntelItem`. It is accepted only when its `EOTHA_INTEL_OFFER_V1` signature verifies under `CLAIM_PUBLIC_KEY` (the same engine key that signs claims and charts), it is for the dock and system of the pilot's docked receipt, its list price is one the engine sells (0/100/250/500, free if and only if 0), its slot is one the engine uses (any of 0 to 11, and past those only an appended item: in 12 a free drifting body call-out or a raider hideout, in 13 a pirate warning, in 14 a raider hideout), a pirate warning is free and a raider hideout paid, and it is the current hour's, expiring when the hour ends and not issued in the future. This service sees one item, not the pool, so it does not check the pool's size, distinct ids or two free items; the signature is what stops a client minting items or prices.
- **No dossier.** The signature covers an item's identity and base terms only, so an item's headline, body, veracity and detail are unsigned and a client relaying them is never believed. Gathering returns the item's signed terms and the voucher, never a dossier. The engine unredacts the detail, and resolves a lead's mission, when the client presents the voucher over the game connection (contracts 1.14.0 `IntelDetailRequest`). Consequences: the voucher's `mission_id` is signed empty; and an outfitter tip's tier gate (`maxOutfitterTier` of the clearance bands) cannot be enforced here and waits on the engine.
- **Clearance.** The pilot's standing with the dock's controlling faction picks a band: Syndicate Tap (low-sec docks only, tips and leads), Probationary (tips, +25% on prices), Civilian (tips, leads, sites, sightings, resource deposits, drifting bodies, pirate warnings, raider hideouts), Registered Operative, Security Level 3 and Admiralty (all categories); Nemesis standing is refused. Flying Colors of that faction at standing 500 or more reads as Admiralty. A free drifting body call-out is read by every band that is not refused, Syndicate Tap and Probationary included. Any other item whose category the band cannot read is `404` to gather; one the band reads but whose own `required_standing` is unmet answers `403 clearance_too_low`.
- **Budget.** 3 gathers per pilot per hour, account-wide (not per dock), plus 1 for an Adept and 2 for a Master Comms Officer, at most 6. Free ambient items cost a point too, never credits; the 2 free items per dock make the rumor tier free. An already gathered item can be gathered again for nothing, within its hour.
- **Vouchers.** Gathering any item (tip, lead, faction call, site, sighting, resource deposit, drifting body, pirate warning or raider hideout) records a `PlayerMissionUnlock` (4 hours, keyed by pilot and intel id; an expired unspent one is renewed with a new nonce) and returns a voucher signed with the service's own voucher key (`EOTHA_MISSION_VOUCHER_V1`, `INTEL_VOUCHER_PRIVATE_KEY_FILE`), never the login or claim key. The signed fields are `issuer_key_id`, `pilot_id` (the JWT `sub`), `mission_id` (always `""`), `intel_id` (the lead the engine echoes as the classified offer's `intel_lead_id`), `category` (the item's, 1 to 9), `station_entity_id`, `system_h3`, `issued_at_ms`, `expires_at_ms` (4 hours on) and a 16-byte random `nonce`; `signature` is the base64 Ed25519 signature over them in the contract's layout, and the response sends bytes as base64 and the station as a UUID. The engine signs a classified `MissionOffer` whose `intel_lead_id` and 16-byte `unlock_voucher_nonce` are the last signed fields, and `POST /game/missions/accept` spends the unlock for that lead and nonce, recording the offer's mission on it (a mission redeems through one unlock only). Only the unlock of a mission lead or faction call (category 2 or 3) can be spent that way.
- **Sightings.** `POST /game/ship/undock`, or a ship state report applying the receipt within 15 minutes of the cast-off, logs each departure in a per-station ring buffer (`StationSightingRecord`, newest 10, at most 4 hours old): ship name, captain name, hull/weapon/shield tier and Flying Colors; never an account id. A ship with stealth rating 0.4 or more (or with Cold Drift aboard) is logged masked, and served with no ship or captain name; one with 0.8 (a tier 5 cloak) not at all. `GET /game/intel/pool` returns the departures that were 15 minutes to 4 hours old when the hour began, so the list is stable for its whole hour. Getting them to the engine is not wired: `GetStationIntelPoolRequest` carries no sightings, so until the contract grows a field for them the engine builds sighting items without this log.
- **Deviations to know about.** The proof of docking is the usual 5-minute docked receipt, not the 30 seconds the proto comment suggests, and it travels as JSON in the `receipt` query parameter of the GET. `is_locked` is an additive field. `PlayerMissionUnlock` also keeps the intel id, category, system, nonce and expiry the voucher needs, and its `missionId` is null until the unlock is redeemed. A voucher's expiry is not cut at the weekly sector reset. Captain traits and crew quirks that change intel (design §5) are not wired yet.

## Customs

Factions stage F4. The engine rolls customs inspections and signs their outcome; the meta-service applies what they cost. The design is `design-factions` §6 and `design-crew` §6.3.

**Bribed completion.** A V2 completion claim with `bribePaidCredits > 0` (accepted only for a covert mission whose offer `carries_contraband_or_operative`) settles as a saved mission. The bribe is deducted from the balance as the payout leaves it, so the claim is refused with `402 bribe_unaffordable` (the mission stays held, nothing changes) when `credits + net payout < bribe`. The Captain and crew earn full XP; the sponsor's reputation *gain* is 75 % of the signed one (`BRIBE_SAVED_REP_MULTIPLIER`; a late completion's loss is unchanged); the rival and the inspecting station lose nothing (the claim must sign `opposedReputationChange` 0); no clandestine bonus is paid (the engine signs none for a bribed run, and the Smuggler's rate does not apply) and no Flying Colors bonus (design-factions §4.3). The ledger row has reason `COMPLETE_BRIBED` and records `bribePaidCredits` (written even when no standing moved). The response adds `bribe_paid_credits`.

**Seizure.** `POST /game/missions/seizure` takes `{ claim }`, the engine's `CustomsSeizureClaim` in camelCase (`pilotId`, `stationEntityId`, `systemH3`, `controllingFactionId` (default `""`), `missionId` (default `""`), `inspectionOutcome` (3 SEIZED or 4 ARMED_BOARDING), `captureTier` (1 to 4), `exposureScoreMilli`, `seizedAtMs`, `nonce` (base64, 16 bytes), `signature` (base64, 64 bytes)), signed over the `EOTHA_CUSTOMS_SEIZURE_V1` payload (`src/lib/customs-seizure.js`; `tests/customs-seizure.test.js` checks the engine's fixed vector). `403` for another pilot's claim or a bad signature, `400` for a claim from the future (more than a minute ahead). Applied once per `(pilot, nonce)` (`CustomsSeizure`): a replay, or a concurrent copy, answers the first body with `replayed: true` and changes nothing.

| Tier | Fine (of the offer's reward) | Sponsor / station reputation loss (× the offer's reputation gain) | Morale (each working crew) | Components | Lockout |
| --- | --- | --- | --- | --- | --- |
| 1 | 15 % | 0.60 / 0.60 | -4 | none | none |
| 2 | 25 % | 0.80 / 1.00 | -8 | CARGO or COMMS -5 points | 15 min |
| 3 | 30 % | 0.80 / 1.20 | -12 | HULL and SHIELDS -15 to -25 | 30 min |
| 4 | 35 % | 1.00 / 1.50 | -18 | HULL, SHIELDS and WEAPONS -20 to -35; one crew member held 30 min | 30 min |

If the claim names a held mission it fails: the mission and its passengers are removed, it can never be accepted again (`409 mission_failed_inspection`), the pilot is fined (never more than the balance; the rest is reported as `fine_unpaid_credits`) and the sponsor (none for a mission tied to no faction) and the faction governing the station (`controllingFactionId`) lose reputation (one combined ledger row, reason `CUSTOMS_CAUGHT`). A mission without `carries_contraband_or_operative` answers `409 mission_not_inspectable` and changes nothing. A claim naming no held mission still damages components, takes morale and locks the station out. The same holds for a further claim (new nonce) naming a mission that already has a seizure: no second fine, reputation loss or refund, and no more hostages freed. Only installed components are damaged, none below 10 %, and the pick and the damage depend only on the claim's nonce. Lockout and detention run from `seizedAtMs`, so holding a claim back does not shorten them; one that has already run out is not recorded. The engine confiscates the cargo itself and signs the lighter hold in its next manifest, so the stored cargo lease is not edited here; the response lists the contraband informationally.

**Lockout.** While a lockout stands, the pilot is refused (`403 station_locked_out`, with `until_ms` and `remaining_ms`) at that station: `POST /game/missions/accept` for an offer originating there, the mission board (`GET /game/missions/cooldown`), and every docked-receipt service with a receipt for it: `POST /ship/upgrade`, `POST /ship/repair`, crew (`/game/crew/*` with a receipt), cargo (`POST /game/cargo/sell`, by the station the sale record names, with or without a receipt), captain (`/game/captain/trait`, `retire`, `doctrine`, `jury-rig`), factions (`/game/factions/colors`, `renounce-paragon`) and charts (`POST /game/charts/sell`, by its `stationId`, with or without a receipt). Mission complete, abandon and disembark are never gated, so a lockout cannot strand a held mission or its hostages. Other stations and other pilots are unaffected. The meta-service refuses these itself; the engine also gets the lockout in the signed `EnforcementProjection` and bars hailing, auto-clearance and docking at that station. A [combat crime](#combat-settlement)'s lockout is a station lockout too, of each station its claim names, and is refused the same way.

**Component health.** Each component carries `healthPct` (default 100; the upgrade route resets it). `computeShipAttributes` scales the attributes the component supplies by `healthPct / 100`: `max_hull_hp`; `max_shield_hp` and `shield_regen_rate`; `radar_range_m` and `identification_range_m`; `cargo_capacity_m3`; `stealth_rating`; `weapon_dps` and `weapon_range_m`; `energy_capacity` and `energy_regen_rate`; `comms_range_m`; `max_speed_mps`. Tiers, mass, berths and cooldown multipliers do not wear, and neither does `sensor_range_m`: it is the planet scan base of the final `sensor_tier` (15, 30, 60, 120, 250 m) times the quality, captain trait and science crew bonuses, so sensor damage shortens it only by capping the tier below 50% health. Repair is priced per missing point by component tier (see `POST /ship/repair`).

**Crew mitigation.** `ship_attributes` gains `customs_evasion_mult` (the engine multiplies both the inspection and the catch chance by it; 1.0 for no crew) and `bribe_cost_mult` (multiplies a bribe demand). `customs_evasion_mult = clamp(1 - Σ M_inspect + Σ L_leak, 0.25, 1.5)`: `M_inspect` is a working member's class term by rank (Doctor 0.12 / 0.18 / 0.25, Engineer 0.10 / 0.16 / 0.22, Navigator and Science 0.08 / 0.13 / 0.18, Pilot 0.05 / 0.08 / 0.12, Chef 0.05 / 0.08 / 0.10, Quartermaster 0.10 / 0.18 / 0.25, Comms Officer 0.10 / 0.18 / 0.28, Diplomat 0.12 / 0.20 / 0.30) times the morale multiplier, plus the flat quirk terms (Cool-Headed 0.05, Charming 0.08, Discreet 0.10, Syndicate Ties 0.15, Nervous Tell -0.06) and the Smuggler's Hold captain trait (0.18); a By-the-Book member contributes no class term. `L_leak` is 0.10 for a Disgruntled (25 to 49) and 0.25 for a Mutinous (1 to 24) member (+0.05 Nervous Tell, doubled for a Loyalist flying against its home faction), and 0 with a Discreet member, the Shadow Broker trait or a Nominal Master Chef aboard. `bribe_cost_mult = 1 - min(0.25, Σ η)` with `η` Doctor and Diplomat 0.05 / 0.10 / 0.15 and Smuggler 0.10 / 0.18 / 0.25 by rank, times the morale multiplier. A detained member (`detainedUntil` in the future) is aboard and keeps their berth but counts for none of it; `crew` listings show `detained` and `detainedUntil`.

**Interpreted values.** The design leaves these open and this service chose them: the Smuggler and the Doctor/Diplomat bribe discounts; that the class inspection terms hold for any payload (the payload specialities are not modelled); the 10 % damage floor; the deterministic damage and detainee picks; the combined ledger row when the sponsor is the governing faction; reputation losses figured on the offer's `reputation_change` (floored at 0) rather than the claim; that a seizure is applied on submission, not on the engine's clock (the 25 % light-injury chance of tier 3 and the 500 credit bail are not implemented); and that a seizure claim never relayed leaves the mission held (the engine refuses its completion); abandoning it first does not avoid the fine, since the abandon keeps the offer (`AbandonedMission.offer`, covert contraband missions only: a mission abandoned before this change has none, and a capture then only frees its hostages). A crew member customs hold cannot be dismissed, moved to standby or promoted to Captain until the hold ends (`409 crew_detained`).

**Schema.** `CrewMember.detainedUntil` (nullable), `AbandonedMission.offer` (nullable JSON), the new `CustomsSeizure` and `StationLockout` tables, `ReputationLedger.bribePaidCredits` (already present) and no other change: additions only. `prisma/migrations/20261028000000_customs_seizure/migration.sql` holds just this change as additive, idempotent (`IF NOT EXISTS`) SQL on top of the baseline (see Database migrations), and applies cleanly on a `db push`ed database too.

## Regulated mining and ore trade (Factions stage F5)

The engine knows where a ship mines and what the ore is; this service owns the wallet, the standings and the stored hold. Constants are in `src/config/regulation.js`; the design is `design-factions` §7. Systems of an `independent` faction need no permit, levy no toll and have no patrol.

**Standing tiers.** Paragon 800+, Trusted 450 to 799, Friendly 150 to 449, Neutral -149 to 149, Unfriendly -499 to -150, Hostile -749 to -500, Nemesis -750 and below.

**Mining permits.** A pilot who hails a faction's station within 500 m gets a signed hail receipt from the engine and redeems it with `POST /game/factions/mining-permit` (the receipt is checked for the pilot, signature, intent, and age: 60 s, 5 s of future skew; a station lockout there refuses it). The price follows the standing with the faction governing the system, read under the pilot's lock: Paragon and Trusted 0, Friendly 150, Neutral 400, Unfriendly 900; Hostile and Nemesis are refused (`403 permit_denied_hostile`); flying the faction's colors is free. A permit lasts 2 hours (`SystemMiningPermit`, one per pilot and system) and is listed in the token's `factions.mining_permits`, which the engine reads. Each receipt is redeemed once, by its nonce (`MiningPermitRedemption`): a repeat of it, even after the permit has expired, is answered with its first result, uncharged; a new receipt for a permit that still runs renews it to 2 hours from then and charges the tier price again.

**Mining violations.** When a Patrol Alert fills, the engine signs a `MiningViolationNotice` and the client relays it with `POST /game/factions/mining-violation`. The faction governing the system takes 10 standing (through the usual caps, ledger reason `MINING_VIOLATION`) and the pilot's transponder is flagged for a mandatory customs inspection for an hour (`Player.customsFlaggedFactionId` / `customsFlaggedUntil`, the later of any running flag and an hour from now), signed into `factions.customs_flagged_until_ms` and `customs_flagged_faction_id`. A second faction citing the pilot while the first citation runs clears the faction (null), so the pilot is cited at every faction's docks until the hour ends. A notice never expires on a clock: its nonce is applied once (`MiningViolation`); a replay changes nothing and answers the first result with the current standings. A notice dated more than a minute ahead of this service's clock is refused. The alert meter itself lives in the engine; only the citation is persisted.

**Export toll.** `POST /game/cargo/clear-export` charges, on the stored ore mined in the dock's system under its governing faction with status `DOMESTIC_OR_FREE` or `PERMITTED_UNDECLARED_EXPORT` (poached ore is never cleared by the toll; the amnesty or seizure applies to it), a share of its baseline market value (`units x base price x purity x (1 + grade x 0.2)`, the base price from `commodities.json` and 10 for a resource it does not list, computed exactly and rounded once): 12 % by default, 6 % Friendly, 3 % Trusted, none for a Paragon or a pilot flying the faction's colors. The cleared lots become `EXPORT_CLEARED` in a new cargo lease generation (the response's token carries it in `cargo`), so the engine session of the old lease cannot overwrite the paid clearance with its next record.

**Domestic sales and the amnesty.** The sale record signs each lot's provenance but not the station's system or faction, so those come from a docked receipt for the sale's own station. Ore mined in the station's system under its faction sold as `DOMESTIC_OR_FREE` earns the faction one standing per 50 units, at most 6 a sale; the part short of a point is kept in `PlayerReputation.domesticOreRemainder` and what a capped sale exceeds is dropped (ledger reason `DOMESTIC_ORE_SALE`, no crew or colors multiplier). `UNLICENSED_POACHED` ore (or any status this service does not know) sold at home is not seized: twice the permit the pilot should have bought plus a 10 % surcharge on the permit's price comes off the proceeds, so settling late always costs more than buying the permit up front (Friendly 315, Neutral 840, Unfriendly 1890; Hostile and Nemesis pay the Unfriendly price), never more than the proceeds, and nothing if the pilot holds a running permit for the system. The amnesty comes off before the Quartermaster bonus and the crew share. Poached ore of a faction's system sold without a docked receipt for that station is refused (`403 docked_receipt_required` / `docked_receipt_wrong_station`), so leaving the receipt out cannot dodge the fee; a replay of a credited sale needs none and answers the first sale's amnesty and standing.

**Schema.** `SystemMiningPermit`, `MiningPermitRedemption` and `MiningViolation` tables, `Player.customsFlaggedFactionId` / `customsFlaggedUntil`, `PlayerReputation.domesticOreRemainder`, `CargoSale.amnestyCredits` / `domesticReputation`: additions only. `prisma/migrations/20261029000000_mining_permits/migration.sql` is the same change as idempotent SQL, as for Customs; `20261029010000_mining_permit_redemptions` adds the redemption table.

## Retirement, succession and Legacy Doctrines (phase 4)

A captain retires while docked with `POST /game/captain/retire`, and a successor takes the seat at Level 1 with no traits. Everything is in `src/config/captain.js` and `src/routes/game/captain-retirement.js`.

**`RetiredCaptain`** is a new table (`pnpm exec prisma db push` creates it; the existing `Captain` columns for promoted crew were already there) and **nothing deletes a row** (`RETAIN_ALL_RETIRED_CAPTAINS`) but the account itself. It snapshots the captain as it left: name, origin and innate class, `finalLevel`, `finalXp`, `missionsCompleted`, `unlockedTraits`, `capstoneTraitId` (the Tier III trait held, if any), `factionStandingsSnapshot` `{ alpha, beta, gamma }`, `primaryFactionId` (the faction stood highest with, or `null` when none is above neutral), the station and system retired at, `assignmentStatus = "RETIRED_IDLE"` and a null `assignedSpaceshipId` (hooks for fleet features). Beyond the plan's columns it stores `receiptNonce`, unique per pilot, which keys retry safety (below). Standings themselves belong to the pilot and are not reset.

| Level | Tier | Fee | Doctrine |
|---|---|---|---|
| 1-7 | `EARLY_DISCHARGE` | 1,000 cr | none |
| 8-9 | `HONORS` | free | one Tier I slot |
| 10 | `MASTER` | free | one slot, Tier I or II |

The body is `{ successorType: "ACADEMY_RECRUIT" | "PROMOTED_CREW", successorCrewId?, successorName?, retirementTier?, legacyDoctrineId?, dockedReceipt, stationId? }`. `retirementTier`, when sent, must be the one the level qualifies for (`400 retirement_tier_mismatch` with `eligibleTier`); an early discharge must be named (`400 retirement_tier_required`), so a retried request can never discharge the new Level 1 captain by accident. The receipt is checked like a trait unlock's (`403 docked_receipt_required | _invalid | _wrong_station`), and a receipt for a dock older than the last the ship's crew settled at is `403 docked_receipt_stale`. A held mission refuses retirement (`409 captain_locked_by_active_mission`, the guard that keeps crew from being shed before a payout).

Everything commits together under the pilot's lock or not at all: the fee (a guarded decrement; `402 insufficient_credits` otherwise), the archive row, the successor, the crew leaving and the doctrine. **The docked receipt's nonce makes it idempotent**: the same receipt sent again (a lost response, a concurrent duplicate) answers `200` with `replayed: true`, the archived captain and a token for the pilot's current state, and changes and charges nothing.

**Successors.** `ACADEMY_RECRUIT` (the default name is `Academy Recruit`, or `successorName`) has no innate class. `PROMOTED_CREW` names `successorCrewId`, one of the pilot's own crew, active or on standby, who must be an Adept or Master (`400 insufficient_rank_for_promotion`) with morale of at least 80 (`400 insufficient_morale_for_promotion` with `minMorale` and `currentMorale`); an unknown or another pilot's id is `404 crew_not_found`. The member leaves the roster (its berth and wage share with it), and the Captain becomes `originType = "PROMOTED_CREW"` with `promotedFromCrewId`, `innateClass`, `innateRank` and the member's `quirkId` (the stored `Q01`-`Q20` id; the plan's names such as `COOL_HEADED` are the quirk `key`s). The innate class is signed into the ship attributes with the effects of that class at that rank at the Nominal morale band plus the quirk's additive class terms (so a Master Engineer with Cool-Headed adds `50 x 1.03` Hz of tuning tolerance), with no wage share, berth, capability bit or resistance. A promoted Engineer also keeps its Phase 3 overdrive, applied as described under [Engineer captains](#engineer-captains-overdrive) below. Any Master with the AMBITIOUS quirk (`Q11`) on the ship **or on standby** who is not the successor resigns at once and appears in the response's `resigned`.

The captain's own traits do not carry over; with them go their berths, crew slots and hull budget point. Crew already aboard stay even if the hull's new limit is lower.

**Legacy Doctrines.** An honors retirement unlocks one slot on its `RetiredCaptain`, a master retirement one that may hold a Tier II doctrine. Name `legacyDoctrineId` in the retire body to fill it and switch it on, or fill it later with `POST /game/captain/doctrine`. At most `MAX_ACTIVE_LEGACY_DOCTRINES = 2` distinct doctrines are active across the account, whoever commands; several retired captains holding the same doctrine count it once, for its effects and for the limit. A retirement naming a doctrine that is not already in force while two others are is `409 doctrine_limit_reached` and changes nothing; switch one off first.

| Doctrine (Tier I / II) | Effect | Applied |
|---|---|---|
| `LEGACY_XP_BOOST` / `_II` | `+10%` / `+20%` Captain XP (rounded down) | XP awards; crew Seniority XP follows the XP awarded |
| `LEGACY_DOCKING_SPEED` / `_II` | `docking_time_mult x 0.9` / `x 0.8` | signed ship attributes |
| `LEGACY_WAGE_CUT` / `_II` | crew wage shares `x 0.9` / `x 0.8` (the 2.5% floor holds) | revenue share and the roster |

- `POST /game/captain/doctrine`: `{ retiredCaptainId, active, legacyDoctrineId?, dockedReceipt, stationId? }` (docked like a trait unlock, since the signed attributes change). `legacyDoctrineId` fills an empty slot once (`409 doctrine_already_chosen` afterwards, `400 doctrine_tier_locked`, `409 no_doctrine_slot` after an early discharge); `active` switches the slot on (`409 doctrine_limit_reached` for a third distinct doctrine) or off. Another pilot's `retiredCaptainId` is `404 retired_captain_not_found`. Returns `{ retiredCaptain, activeDoctrineIds, ship_attributes, token }`.
- `POST /game/captain/jury-rig`: see [Engineer captains](#engineer-captains-overdrive).
- `GET /game/captain/retired`: the Hall of Command, `{ retiredCaptains, activeDoctrineIds, maxActiveDoctrines, doctrines }`, oldest first, with the doctrine catalog.

#### Engineer captains (overdrive)

A captain promoted from an Engineer overdrives components exactly as a crew Engineer does (the final Phase 3 rule above), at the innate rank: a **Master Engineer captain can overdrive 2 components**, an Adept 1. The captain is the Engineer: **the "+2" is two overdrive slots, each lifting one selected component one effective tier, not +2 tiers**. Everything else of the Phase 3 rule holds unchanged: only installed `ENGINES`, `ENERGY`, `RADAR` and `SHIELDS` qualify, a selected T1 to T4 component is signed at `min(storedTier + 1, 5)`, a T0 or missing one is `409 COMPONENT_NOT_INSTALLED`, a T5 one `409 jury_rig_already_max_tier`, and stored tiers, health, prices and the hull budget never change (the innate Engineer gives **no hull budget point**). A captain has no morale, so its overdrive is always on, as at the Nominal band the rest of its innate class uses. The Master Pilot keeps the merged Phase 3 terms (`+25%` speed, `-40%` docking time), and the other classes theirs.

- `POST /game/captain/jury-rig`: `{ componentTypes, dockedReceipt, stationId? }`, docked like a trait unlock; `[]` clears the selection and a new selection replaces the old. Refused with `409 captain_not_engineer`, `409 jury_rig_slots_exceeded` (with `slots`), `409 COMPONENT_NOT_INSTALLED`, `409 jury_rig_already_max_tier`, the receipt `403`s, and a schema `400` for duplicate, ineligible or more than two types. Returns `{ captain, ship_attributes, token }`, where `captain.innate.juryRig` is `{ slots, selectedComponentTypes }`.
- The selection is stored on `Captain.juryRigComponentTypes` (a new additive `Json` column, default `[]`) and is carried in the signed innate effect id, so login and every reissue sign it. A new captain, whether an Academy recruit or another promoted member, starts with none; a promoted crew Engineer's own selection leaves with it.
- If an Engineer crew member is aboard as well, the two selections are joined as a set: a component both pick is lifted one tier, never two.

Every response that changes state (retire, doctrine, captain jury-rig) carries `ship_attributes` and a `token` re-signed for the pilot as it now stands; login tokens include the active doctrines and the innate class too.

## Combat claims

Combat (eotha-contracts 1.33.0) is simulated by the engine, which never reads a crew class, rank, quirk or trait. Behind the off-by-default **`COMBAT_ENABLED`** switch (`true` or `1`), the meta-service's side of the engine's `RTSE_COMBAT`: off, no token carries a combat claim, no combat data is read and no combat outcome is settled. On, every session token carries what the crew and the captain mean for a fight as plain numbers, computed by `src/lib/combat-orders.js` from the constants in `src/config/combat.js`. Login, refresh, dev login and every token reissue compute both claims fresh from the database (a reissue never copies them from the caller's token), so they follow every change to the crew, the components or the captain. Older engines ignore them.

- `engines_offline_until_ms` and `engines_offline_started_at_ms`: Unix ms a ship disabled in place after a combat defeat gets its engines back, and when that restore began (the defeat), as [Combat settlement](#combat-settlement) stored them; both `0` while its engines work.
- `combat.orders`: the crew bridge orders the pilot may give, one per `CombatOrderId`, sorted by id. Each crew member at Nominal morale or better (Flying Colors shift included), not held by customs and not traumatized grants its class's order: Gunner `PRECISION_VOLLEY` (1), Engineer `EMERGENCY_SHUNT` (2), Pilot `EVASIVE_BURN` (3), Navigator `CLUTTER_SCREEN` (4), Science `HARMONIC_BREACH` (5), Doctor `COMBAT_TRIAGE` (6), Chef `GALLEY_RALLY` (7), Comms Officer `ECM_JAM` (8), Diplomat `PARLEY_STANDDOWN` (9), Smuggler `DECOY_FLARE` (10) and `PARLEY_STANDDOWN`, Quartermaster `SECURE_HOLD` (11). An order two members grant is given once, by the stronger (the earlier hired on a tie); a ship with a working (50% health or better) STEALTH Tier 3 or better carries its own `DECOY_FLARE` (`crew_id` `""`, strength 1000) when no Smuggler does. Each order is `{ order_id, crew_id, strength_milli, cooldown_beats, energy_cost, reliability_bp }`: `strength_milli = round(1000 x rank x mult)` with rank 0.75 / 1.00 / 1.35 (Novice / Adept / Master) and mult the member's morale band (1.00, or 1.15 Inspired from 85, a Perfectionist's 88) plus its quirk class terms (EAGER +0.10, LAZY -0.10, COOL_HEADED +0.03, AMBITIOUS +0.05 at Master, PERFECTIONIST +0.12 Inspired); `reliability_bp` is 8500 for a FLAKY member below 85 morale, otherwise 10000. A LOYALIST homed in a great faction adds `refuse_faction` (its home) and, when that faction has a rival (alpha and beta), `bonus_faction` (the rival) and `bonus_strength_milli` (the strength with +0.15 against it); the fields are absent otherwise.
- `combat.crew_pool`: every crew member aboard (not held by customs) a fight can injure, `{ crew_id, trauma_resist_bp }`, the resistance 3000 for COOL_HEADED and 2000 for SPARTAN and absent when 0.
- `combat.aggregates`, from the crew who can give orders (`morale_mult` is the band alone, 1.00 or 1.15): `max_orders_per_beat` (1 up to Hull Tier 2, else 2), `disengage_beat_delta` (-1 with an Adept or better Pilot), `intent_reveal_tier` (0 to 2, from a working RADAR's tier or a Navigator or Science officer's rank), `cargo_protection_bp` (Quartermaster 1500 / 2500 / 3500 x morale_mult, plus 1000 for a working CARGO Tier 4 or better, at most 6000), `trauma_chance_mult_milli` (Doctor, floor 300), `wear_mult_milli` (Engineer, floor 500), `sentinel_response_mult_milli` (Comms Officer), `first_strike_bonus_bp` (Smuggler), `enemy_stance_leak_bp` (1000 with any NERVOUS_TELL aboard), `quality_wear_mult_milli` (per installed component a fight can wear: 1250 Cheap, 1000 Basic, 700 Artisan) and the engine-restore multipliers below. The design has no rule yet for `accuracy_bonus_bp`, `evasion_bonus_bp`, `salvage_bonus_bp` or `parley_discount_bp`, so they are left out (absent means 0).
- Engine restore: `engineer_crew_id` names the Engineer who can give orders (absent without one). `engine_restore_mult_milli` multiplies the engine's restore timer while that Engineer is unhurt and `engine_restore_no_eng_mult_milli` once it is injured on the losing beat, both held to [400, 1100]: the Engineer takes 15% / 28% / 42% x morale_mult off (a LAZY Engineer adds 10%); SPARTAN x0.90, COOL_HEADED x0.92, EAGER (Nominal or better) x0.92, PERFECTIONIST (88 or more) x0.92 and QUICK_STUDY x0.95 each count once when any working, unhurt crew member or a promoted captain holds them (the injured Engineer's own quirk not in the second multiplier); `H1_TRIM_THRUSTERS` x0.90, `H5_DEAD_RECKONING` x0.85 and a captain promoted from an Engineer x0.85.

The fullest roster (8 crew, 9 orders, every member a LOYALIST) keeps the claims under 3 KB.

### Combat settlement

The engine signs the end of every fight as a `CombatOutcomeClaim` (`EOTHA_COMBAT_OUTCOME_V1`, verified against `CLAIM_PUBLIC_KEY`). It reaches this service on two paths, and both settle it through one transaction keyed by the claim's nonce (`CombatLedger`, `src/lib/combat-settlement.js`): whichever arrives first commits every effect and raises the pilot's authority revision, and the other is answered from what was committed, so nothing is ever applied twice. A pilot's fight also settles only once, by the claim's `combat_id` (kept on the `CombatLedger` row as `combatId`, unique per pilot): a claim with a new nonce for a fight the pilot already settled, as an engine restarted after a crash signs a finished fight again, applies nothing and is answered as a repeat with the first settlement. Both need `COMBAT_ENABLED`.

- `POST /internal/v1/rtse/penalty-events` with `PENALTY_KIND_COMBAT_OUTCOME`: the engine's own delivery, sent whenever the fight cost the pilot anything, so disconnecting cannot dodge it. It is checked and acknowledged like the other kinds; the ack's `engines_offline_until_ms` is `0` unless the claim was a defeat the ship was not towed from (below), and a `DUPLICATE` returns the value first committed. Without `COMBAT_ENABLED` the kind is `REJECTED` as `UNSUPPORTED_KIND`, as before.
- `POST /game/combat/settle` (Protected): the client's relay of `ServerFrame.combat_result.claim`. Body `{ claim }`, the claim as camelCase proto-JSON (bytes as base64, `completedAtMs` as a decimal string or number, enums by name or number). Returns the settlement summary, the balance `credits`, `replayed` (true when the claim was already settled, by either path) and a re-signed `token`. `400 combat_claim_malformed` for a claim that is not the shape of one; `403 combat_claim_invalid` when it is not signed for this pilot, or (with `problem`) breaks the contract's verifier rules or ends more than 60 s ahead of this service's clock; `409 combat_nonce_conflict` when the claim's nonce already settled another pilot's fight; `404 combat_disabled` without `COMBAT_ENABLED`; `503 CLAIM_KEY_NOT_CONFIGURED` without the claim key.

What a claim settles, in this order, under the pilot's lock:

- **Pay.** `reward_credits` (bounty or siege relief: in a shared siege each pilot's own claim carries its share, and the finish bonus for the pilot who broke the siege) is split with the crew's wage shares as any payout is, and the rest credited, never past the balance's 32-bit cap. `captain_xp` goes to the captain, and `faction_rep_delta` to `rep_target_faction` (`alpha`, `beta`, `gamma` or `independent`).
- **Wear.** Each `component_wear` entry takes its points off that installed component's `healthPct`, never below 10; a component below 50 loses its advanced mechanics, as any damage does.
- **Crew.** The crew in `used_crew_ids`, whatever their class, and a Gunner on an armed ship are utilized: a paid fight settles the crew like any payout (a utilized member gains 4 morale, an idle one counts a missed settlement); an unpaid fight only resets the idle streak of those who served. Each utilized member earns `round(captain_xp / 4)` seniority XP, held to 30..80, times its quirk's multiplier, but only from a fight the crew fought: a victory (`VICTORY_CLEAR` or `VICTORY_ROUTED`) or one with `beats_elapsed` of at least 2. A fight that ended on its first beat without a win, such as an instant disengage, pays no seniority XP (`COMBAT_CREW_XP_MIN_BEATS` in `src/config/combat.js`). Every active crew member in `injured_crew_ids` is traumatized for 45 minutes from the end of the fight (`traumaType` `COMBAT_INJURY`, treated at an infirmary like any trauma); a trauma already over, or shorter than one the member has, changes nothing.
- **Defeat** (`DEFEAT_DISABLED`, `applyDefeatOutcome`, the one place a different ruleset would change). Never a debt. Settled in time by a pilot who can pay `penalty_credits`, the tow fee is taken and the ack answers `0`: the engine tows the ship. A pilot who cannot pay is charged no tow fee, and neither is one whose settlement is late, later than 5 s before `completed_at_ms + restore_duration_ms` (the ship has restored itself by then): the ship stays disabled in place from `completed_at_ms` until `completed_at_ms + restore_duration_ms`, both stored on the ship (`enginesOfflineStartedAt`, `enginesOfflineUntil`) and returned as the ack's `engines_offline_until_ms`, so the engine's provisional countdown never moves. They ride on the session token and the admission's resume state while the countdown runs, so a reconnect or an engine restart resumes it exactly. Of two defeats the later one governs what is stored. Every working crew member aboard loses 12 morale, 6 while a working Doctor or Chef who is not traumatized is aboard, none with COOL_HEADED.
- **Quirk reactions**, after everything above, for each working crew member aboard (morale above 0, not held by customs), its loss scaled by the captain's traits like any other: BY_THE_BOOK loses 8 when the pilot started a fight with a merchant or mining barge (`player_initiated` with `primary_enemy_role` `MERCHANT` or `MINER`), in any zone and however it ended; a LOYALIST homed in a great faction loses 12 for any fight whose `primary_enemy_faction` is its home, and gains 6 for a victory over its home's rival (alpha and beta); SPARTAN gains 3 for a victory with `hull_end_pct` below 70; PERFECTIONIST loses 6 on `DISENGAGED`. Attacking a harmless ship (the same merchant or mining barge fight, in any zone and however it ended) also costs every working member 5 (`CIVILIAN_ATTACK_MORALE_LOSS` in `src/config/combat.js`), taken before its quirk's reactions and never stacked on them: a member whose quirk losses for the fight already come to at least 5 (BY_THE_BOOK's 8, a LOYALIST's 12 against its home, a PERFECTIONIST's 6 for breaking off) loses only those, and smaller quirk losses give way to the 5; a quirk's gain still applies, except to a member the 5 leaves at morale 0, which stays resigned.
- **War privateering.** A victory in a fight the pilot started against a merchant or mining barge of alpha or beta, in a contested border system (the engine's territory lookup of `system_h3` finds an uncontrolled cell with both alpha and beta among its ring-1 neighbors), while the pilot flies the colors of that faction's rival, gains 10 standing with the colors (ledgered as `COMBAT_PRIVATEERING`), on top of the claim's own `faction_rep_delta`. The lookup is made before the settlement's transaction and only for such a claim; one that fails, or a service without the territory lookup configured, pays nothing.
- **Other costs.** Any other outcome's `penalty_credits` (a fine, a parley buyout) is taken up to the balance, never beyond it. A defeat's fine is signed apart from its tow fee, as `fine_credits` (eotha-contracts 1.36.0), and taken after the tow is decided, out of whatever balance is left, up to that balance and never beyond it: whether or not the ship was towed and however late the defeat settles, and without moving the restore countdown. A claim with a non-zero `fine_credits` on any outcome but `DEFEAT_DISABLED` breaks the contract's verifier rules and is refused.
- **Crimes** (combat phase 2B: a merchant, mining barge or Sentinel attacked in a faction's space). A claim's `station_lockout_min` and `issue_customs_citation` are imposed by the faction its standing change names (`rep_target_faction`, which the engine signs as the controller of the system), only when that is a great faction (`alpha`, `beta`, `gamma`); a claim naming any other imposes neither. Both run from the end of the fight (`completed_at_ms`), so a late settlement can neither extend nor revive them. The **lockout** bars the pilot for `station_lockout_min` minutes from the stations the claim names in `lockout_station_ids` (eotha-contracts 1.37.0: the faction's stations and outposts in the fight's system, each once, as lowercase hyphenated UUIDs), and from no other: never the faction's stations in other systems. Each is a station lockout as a customs capture imposes one (`StationLockout`, tier `0`; a lockout already standing there that ends later keeps its end and tier), so it is listed in `GET /game/missions/lockouts` and the token's `active_lockouts`, refuses that station's services (see [Customs](#customs)), and reaches the engine in the signed `EnforcementProjection` as a lockout whose `faction_id` is the station's id, which the engine checks at that station's dock. No projection entry names the faction. A claim naming no station, as every claim from an engine older than 1.37.0 does, bars none. A claim that names a station that is not a lowercase hyphenated UUID, or names any without a `station_lockout_min`, breaks the contract's verifier rules and is refused; `lockout_station_ids` is signed as a last suffix only when it is not empty. The **citation** is a customs citation by that faction for 60 minutes (`COMBAT_CITATION_MS`), as a filled mining Patrol Alert issues one: listed in the projection as `combat:<nonce>` and set on the session token's `customs_flagged_until_ms` / `customs_flagged_faction_id` the same way (a citation by another faction still running makes the flag cite the pilot with every faction). The citation is kept on the claim's `CombatLedger` row (`citationFactionId`, `citationIssuedAtMs`, `citationUntil`); the lockout only as the `StationLockout` rows (the row's `lockoutFactionId` and `lockoutUntil`, which held the faction-wide lockout before 1.37.0, are no longer written or read).

Cargo is never settled from a combat claim: a forfeit or loaded salvage reaches this service through the signed `CargoManifest` (`POST /game/cargo/manifest`), a forfeit also through the engine's own `CargoLossClaim` (see [Engine-delivered cargo losses](#engine-delivered-cargo-losses)), and `salvage_lots` is a record only.

The summary (kept in `CombatLedger.summaryJson`, returned as first committed on a repeat): `combatId`, `nonce`, `outcome`, `completedAtMs`, `settledAtMs`, `recoveryMode` (`TOWED`, `DISABLED_RESTORING`, or `null` for any outcome but a defeat), `settledLate`, `towFeeCredits`, `enginesOfflineStartedAtMs`, `enginesOfflineUntilMs`, `grossCredits`, `crewShareCredits`, `netCredits`, `crewPayouts`, `penaltyCreditsCharged` (on a defeat, the tow fee taken), `fineCreditsCharged` (the part of a defeat's `fine_credits` taken; absent from a summary committed before this field existed), `captainXp` (as awarded), `captainLevel`, `reputation` (`{ factionId, delta, standing }` or `null`), `privateering` (the same shape, or `null`), `crime` (`{ factionId, lockoutStationIds, lockoutUntilMs, citationIssuedAtMs, citationUntilMs }`, each time `0` and `lockoutStationIds` empty for what was not imposed and `factionId` `null` when no great faction imposes it, or `null` for a claim that signs no crime; `lockoutStationIds` is absent from a summary committed before this field existed), `componentHealth` (`[{ type, wearPct, healthBefore, healthAfter }]`) and `crewUpdates` (one entry per crew member changed: morale before and after, utilization, `seniorityXpGained`, `trauma`, `moraleShock`, `civilianAttackLoss` (the morale the attack on a harmless ship took, when it took any), `quirkEffects`: `[{ quirk, effect, moraleGain | moraleLoss }]`, the reactions above).

## Authentication model

**Identity.** `Player` is Better Auth's `user` (`callsign` is its `name`), so every table keyed by `playerId` keeps working. Better Auth's `session` and `account` models live in `auth_session` and `auth_account`; a guest is a player with `isAnonymous = true`, a placeholder email and the unusable password hash `!`, bound to its device through `GuestDevice` (only a SHA-256 of the device id is stored).

**Better Auth's HTTP handler is not mounted.** Every sign-in goes through the routes above so the attestation check cannot be bypassed; they drive Better Auth in-process. Passwords are verified by `src/lib/password.js` against `Player.passwordHash`, so existing players, their argon2id hashes and the legacy SHA-256 upgrade-on-login keep working unchanged; Better Auth's `emailAndPassword` is not enabled. Better Auth's `jwt` plugin is not used either: it keeps its own generated keys, while the RTSE needs tokens signed by the shared keypair with the existing claims.

**Tokens.**
- *Access token*: an EdDSA JWT signed with `keys/private.pem` carrying exactly the claims the RTSE validates today (`sub`, `callsign`, `home_h3`, `ship_attributes`, `factions`, `iat`, `exp`, plus optional `active_mission` and `ship_id`, and `combat`, `engines_offline_until_ms` and `engines_offline_started_at_ms` with `COMBAT_ENABLED`; see [Factions](#factions-1) for `factions`, [Faction missions (V2)](#faction-missions-v2) for `active_mission` and [Combat claims](#combat-claims) for the last three). `ship_id` is the id of the pilot's active ship, the one an `AwayCrewManifest` is bound to (see [Planetary expeditions](#planetary-expeditions-schema-claim-verifier-crew-manifest-and-settlement)): a sign-in adds it when the ship row exists, and every token a route reissues reads it again, so only a token minted before the pilot's ship was first created (the first authenticated ship or crew call creates it) carries none. `ship_attributes.hull_tier` (integer 1 to 5) is the tier of the pilot's HULL component, so the engine reads the hull tier directly instead of deriving it from `max_hull_hp`; it is recomputed with the other attributes whenever the token is minted or reissued (including after `POST /ship/upgrade`), and guests stay at 1 because they cannot upgrade the hull. `ship_attributes.passengers_aboard` is the persisted passenger count, bounded by `passenger_capacity` (see [Passengers aboard](#passengers-aboard)). It is stateless and short-lived (`ACCESS_TOKEN_TTL_SECONDS`, default 15 minutes). Tokens retain a `kid` header, so the RTSE can keep pinning `keys/public.pem` or later fetch `/.well-known/jwks.json`. `POST /ship/upgrade` re-signs claims but keeps the original `exp`, so only a refresh extends a login. A token from `POST /game/cargo/lease` also carries a `cargo` claim (see [Cargo persistence and sales](#cargo-persistence-and-sales)); no other token does.
- *Presenting the access token*: authenticated routes read it from `Authorization: Bearer <jwt>`, or, only when no Bearer is present, from `X-Eotha-Token: <jwt>`. A browser behind a basic-auth tunnel (the ngrok dev client) cannot send `Authorization`, because it overrides the cached basic-auth login. Both sources get the same signature, issuer and expiry checks. The RTSE-facing internal routes accept neither (see the workload-identity note under the internal routes).
- *Refresh token*: opaque, single-use, stored hashed. Every login creates a Better Auth session; that session's refresh tokens form the token family. Each refresh consumes the presented token and issues its successor. Presenting a consumed token means a copy exists, so the family is revoked and the Better Auth session deleted. A refresh also fails once the session expires (`SESSION_TTL_DAYS`, default 90) or is logged out. Better Auth has no built-in rotation or reuse detection, so this is implemented in `src/lib/refresh-tokens.js`.
- `/auth/dev-login` keeps minting its 24-hour token, because the dev client has no refresh flow.

**Linking.** `POST /auth/link/email` (development only) and Google (below) convert a guest in place (same id, `isAnonymous` becomes false). The conversion is a single guarded update (`convertGuest` in `src/lib/identity.js`), so concurrent link attempts cannot both win.

### Starting credits

Every account starts with `ACCOUNT_STARTING_CREDITS` (`src/config/auth.js`, env `ACCOUNT_STARTING_CREDITS`, default `500`); a guest starts with `0`.
- A new email account (`POST /auth/register`, development only) and a new Google player have the credits from creation, set in the insert itself (the Better Auth `user.create.before` hook in `src/lib/auth.js` for Google).
- A guest receives them once when it links an account, Google or (in development) `POST /auth/link/email`. The credit increment is part of the same guarded `UPDATE` that sets `isAnonymous = false` (`convertGuest`), so it commits or fails with the conversion: a retry, a double click or a concurrent link finds the player already converted and grants nothing, and a rejected link (a taken email, say) grants nothing. Credits the guest already holds are kept and the grant is added to them.
- The grant is recorded in `Player.accountCreditsGrantedAt` (null for a guest that has not linked, and for dev-login pilots), the counterpart of `devCreditsGrantedAt`. Dev login is unchanged: it grants only `DEV_STARTING_CREDITS`, never the account credits.
- Existing accounts are not backfilled; only accounts created, and guests linked, from this change on are granted.

### Sign in with Google

Google is a Better Auth social provider (`src/lib/auth.js`), **on only when both `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set**. With neither set the provider is off, the three routes below do not exist (`404`), and nothing else changes, so development and tests are unaffected. Setting only one of them stops startup, as does enabling Google in production without `BETTER_AUTH_URL`.

**One public base URL.** `BETTER_AUTH_URL` is the service's public address as browsers reach it, *including* the path a reverse proxy adds. The demo serves the single-page client and the API from one origin and the proxy strips an `/api` prefix, so it is `https://demo.eotha.com/api` while this service sees plain `/auth/...`. Everything derives from it: Better Auth's base is `<BETTER_AUTH_URL>/auth`, Google's redirect URI is `<BETTER_AUTH_URL>/auth/callback/google`, and the browser is returned to the client at the URL's origin (`https://demo.eotha.com`). Unset, it is `http://localhost:<PORT>`.

**Register this redirect URI in Google Cloud** (OAuth client of type *Web application*, under *Authorized redirect URIs*), and nothing else:

```
https://demo.eotha.com/api/auth/callback/google
```

(For local development with `BETTER_AUTH_URL=http://localhost:3000`, add `http://localhost:3000/auth/callback/google`.) No JavaScript origin is needed: the token exchange is server to server.

**The browser flow** (the client is on the same origin as the API, so `/api/...` below is `/...` on this service):

1. `POST /api/auth/google/start` with body `{}` (optionally `{ returnTo: "/path?query" }`, a same-origin path, default `/`; anything else is `400 invalid_return_to`). Anonymous: signs in or signs up. With the guest's `Authorization: Bearer <access token>` (or `X-Eotha-Token`): links Google to that guest instead; a player that is not a guest gets `409 already_linked`. Answers `{ url }` and sets Better Auth's state cookie; call it with a same-origin `fetch` (so the cookie is kept) and then set `window.location = url`.
2. Google sends the browser to `GET /api/auth/callback/google`. This service finishes the sign-in or link and redirects the browser to `<origin><returnTo>#eotha_auth_code=<code>`, or `#eotha_auth_error=<error>` on failure (`access_denied` when the user cancels at Google, `state_mismatch` when the browser lacks the start cookie, `account_already_linked_to_different_user` when that Google account belongs to another player, and so on). Better Auth's own session is never given to the browser.
3. The client reads the fragment, clears it (`history.replaceState`), and calls `POST /api/auth/google/exchange` with `{ code }`, plus optional `latitude` and `longitude` (where the browser reports the player is; they place a new player's home harbor, see [Session response](#session-response); `/google/start` takes no location). It gets the same body as guest, login and refresh: `{ token, refreshToken, expiresIn, gateway_ws_url, created, player: { id, callsign, anonymous, spawn_point } }` (`created` is true only for a brand-new account). An unknown, used or expired code is `401 invalid_code`.

**Why a one-time code in the fragment.** The long-lived refresh token must not sit in a URL, where proxies, access logs, browser history and `Referer` headers keep it. The fragment is never sent to any server, and what it carries is only a 256-bit random code that is valid for 60 seconds, single use (an atomic delete, so concurrent exchanges cannot both win) and stored only as a SHA-256 in `auth_verification`. The access and refresh tokens come back in the exchange response body, which is not cached (`Cache-Control: no-store`). The callback answers with `Referrer-Policy: no-referrer`.

**Players.** A new Google user becomes a player with a generated `Pilot-xxxxxxxxxxxx` callsign (never the Google profile name, which is not unique or safe to publish), their Google email and no password. A returning Google user resolves to the same player through the linked `google` account row, from any browser. Google never attaches itself to an existing email/password player just because the emails match (`disableImplicitLinking`); that is refused with an error in the fragment.

**Linking a guest in place.** The guest's start call carries its access token; Better Auth links the Google account to that player and the `account.create.after` hook runs the same guarded `convertGuest` update as `POST /auth/link/email`. The player id, ship, credits and every other row are untouched, `isAnonymous` becomes false, the guest hull lock lifts, and the exchange returns a session for the same player id. The guest's device binding stays, so `POST /auth/guest` from that device answers `409 device_account_linked`: the client signs in with Google instead.

The Google call itself is mocked in `tests/google-signin.test.js`; nothing in the test suite reaches Google.

### Session response

`POST /auth/guest`, `POST /auth/login`, `POST /auth/refresh` and `POST /auth/google/exchange` all return `{ token, refreshToken, expiresIn, gateway_ws_url, player: { id, callsign, anonymous, spawn_point } }` (plus `created` for guest and Google):

- **Home harbor and spawn point.** A player created without a `SpaceHarbor` (a guest or a Google player) is given one the first time a session is issued (`ensureHarbor` in `src/lib/harbor.js`). The token's `home_h3` claim is the harbor's cell, and `spawn_point` (`{ latitude, longitude, h3_index }`, the shape dev login returns) is the harbor.
  - **From the browser's location.** `POST /auth/guest` and `POST /auth/google/exchange` take optional `latitude` and `longitude` (numbers, WGS84 degrees; latitude -90 to 90, longitude -180 to 180), which the client gets from the browser's geolocation. When both are usable, the new harbor is placed in the resolution 8 H3 cell (about 0.7 km², `HARBOR_H3_RESOLUTION` in `src/config/harbor.js`) that holds them, at the **center of that cell**: the stored `latitude`, `longitude` and `h3Index` all describe the cell, and the reported coordinates themselves are never stored, so the harbor does not reveal the player's precise position.
  - **Default.** When they are missing, not numbers (a numeric string such as `"37.7"` included), not finite or out of range, the request is not refused: the new harbor is the default dev login also uses, latitude `37.7749`, longitude `-122.4194`, H3 cell `8828308281fffff` (San Francisco, `DEFAULT_HARBOR` in `src/config/harbor.js`).
  - **Never moved.** The location only places a harbor the player does not have yet. Players that already have one, whether registered with one, given one by an earlier sign-in or created earlier, keep it unchanged whatever a later sign-in reports; a guest created before harbors existed gets one (from the location, else the default) on its next sign-in, and on its next refresh the default. Linking an email or Google account keeps the guest's harbor. Concurrent first sign-ins create exactly one harbor (an `ON CONFLICT DO NOTHING` insert), and every one of them returns it.
  - **Spawn faction standing.** The sign-in that creates the harbor asks the engine which faction controls the harbor's cell and each of its ring-1 neighbors (`GET /internal/v1/territory/{h3_cell}` on the engine's private listener at `RTSE_INTERNAL_URL`, with the `X-Eotha-Workload-Credential` header set to `INTERNAL_RTSE_CREDENTIAL`; protobuf `eotha.internal.v1.TerritoryLookupResponse`, `src/lib/territory.js`). When a faction controls the cell, the player starts at `+35` with it. When none does, each faction starts at `+5` for every neighboring cell it controls: two `gamma` neighbors and one `alpha` neighbor give `gamma +10` and `alpha +5` (`spawnStandingGains` in `src/config/factions.js`). The standing is written once, through the usual bounds and caps, ledgered as `SPAWN_TERRITORY`, and is already in the first token's `factions` claim. Only the call whose insert created the harbor grants it, so concurrent first sign-ins grant it once; a harbor that already exists (a later sign-in, a registered or dev-login pilot) never does. When `RTSE_INTERNAL_URL` or the credential is unset, or the engine does not answer `200` within 2 seconds, the harbor is created with no standing and the sign-in succeeds; it is not retried later.
- **`gateway_ws_url`.** The engine WebSocket address, from the same configuration as dev login (`GATEWAY_WS_URL`, else the local default; see [Gateway address](#gateway-address)), never from the request.
- **Starting credits are unchanged.** Only dev login grants `DEV_STARTING_CREDITS`; new guests and Google players still start with `0` credits.
- Dev login is unchanged. `POST /auth/link/email` still returns only a fresh token (no `gateway_ws_url`).

### Running the demo with `NODE_ENV=production`

`NODE_ENV=production` (also the default when unset) switches off exactly four things: `GET /auth/dev-login`, `POST /ship/dev/passengers`, `POST /auth/register` and `POST /auth/link/email` (`404`). Also in production, [device attestation](#device-attestation) refuses guest and password sign-in until a verifier is registered, which a browser demo cannot satisfy. For the demo set **`ALLOW_UNATTESTED_SIGNIN=true`**: it lets `POST /auth/guest` and `POST /auth/login` run with no verifier registered, exactly as development does (a registered verifier is still enforced, and startup logs a warning). It is off by default. It does not turn registration or email linking on. A demo that offers only guest and Google sign-in has to refuse `/auth/login` at its proxy, and should refuse `/auth/register` and `/auth/link/email` there too as a second line.

Guests and Google players get a home harbor, a spawn point and the gateway address just as dev login pilots do (see [Session response](#session-response)). What a production guest or Google player still hits:

- **Starting credits.** A new Google player starts with `ACCOUNT_STARTING_CREDITS` (500); a guest starts with `0` and receives them when it links an account. `DEV_STARTING_CREDITS` is granted only by dev login. See [Starting credits](#starting-credits).
- **Guest limits** (apply in every environment): guests cannot upgrade the `HULL` (`403 guest_hull_locked`) or buy a `LANDER` (`403 lander_restricted_guest_or_t1`); linking Google (or, in development, an email) lifts both, keeping the same player. Every upgrade also needs a docked receipt from the engine.
- **Dev client conveniences** (callsign choice, the 24-hour dev token without refresh) exist only for dev login.

### Guest hull lock

Guests cannot upgrade the `HULL` component: `POST /ship/upgrade` refuses it with `403` and `{ "code": "guest_hull_locked" }`; nothing is charged or changed. Other components upgrade as usual. Whether a player is a guest is read server-side from the identity record (`Player.isAnonymous`) on every request, never from the token or the request body, and the access-token claims are unchanged, so the RTSE sees exactly what it did before. Linking an account (Google today, email in development, Apple later) keeps the same player id and lifts the lock immediately, even for tokens issued while the player was still a guest.

### Device attestation

> **Production sign-in is intentionally unavailable until real verifiers are wired.** Outside `NODE_ENV=development`, `POST /auth/guest` and `POST /auth/login` (including existing email/password players) are refused with `503 attestation_unavailable` until Play Integrity and App Attest verifiers and their credentials are registered. Wiring them is the first follow-up.

`POST /auth/guest`, `POST /auth/login` and `POST /auth/register` (development only) are guarded by `fastify.requireAttestation`. It is strict: when verification fails, or when no verifier is configured outside `NODE_ENV=development`, the request is refused (`403 attestation_failed` / `attestation_required`, or `503 attestation_unavailable` when unconfigured). There is no restricted-token fallback. In development with no verifier registered the check is skipped so local flows work.

Verifiers implement `{ platform, verify({ token, deviceId }) => { ok } }` (`src/lib/attestation/index.js`) and are registered with `fastify.attestation.register(...)` or the plugin's `verifiers` option. `createPlayIntegrityVerifier` implements the Play Integrity verdict policy (package name, `PLAY_RECOGNIZED`, `MEETS_DEVICE_INTEGRITY`, freshness, nonce = base64url SHA-256 of the device id); the Google call that decodes the token is injected as `decode`. **No verifier is registered by default**, so a deployment must register one before clients can sign in. App Attest / DeviceCheck verifiers are not written yet.

### Linking Apple and native Google later

Browser Google sign-in exists (see [Sign in with Google](#sign-in-with-google)); Apple and the native Android Google ID-token flow do not. The wiring is in place:

1. **Apple**: add `socialProviders: { apple: { clientId, clientSecret, appBundleIdentifier } }` to `createAuth` in `src/lib/auth.js` (credentials from env) and add an attested, authenticated route that calls `auth.api.linkSocialAccount` with the iOS `identityToken` for the calling player (`linkSocial`, not `signIn.social`, so the guest keeps its id; Better Auth's sign-in path would create a second user and delete the guest).
2. **Native Google**: the same with the Android ID token against the already configured `socialProviders.google` (its client id must then accept that token's audience).
3. **Play Games**: Google's general ID token does not carry the Play Games `playerId`, so it needs a small Better Auth plugin that exchanges the `serverAuthCode`, reads `playerId` from `games/v1/players/me` and records an `account` with `providerId: 'play-games'` for the calling guest (rejecting an identity already linked to another player; the `(providerId, accountId)` unique key backs this up).

Whichever way the account row is created, the `databaseHooks.account.create.after` hook in `src/lib/auth.js` calls `linkExternalAccount`, which promotes the guest, lifting the hull lock. A returning player on a new device signs in with the provider identity instead of linking.

### Engine claim key

The RTSE signs mission offers, mission completion claims, planet charts, system charts, docked receipts, cargo manifests, sale records, cargo loss claims, NPC ransom receipts and NPC trade records with its own Ed25519 key, and this service verifies them. That key pair is **not** the login key: the engine holds the private half (its `RTSE_EXPLORATION_SEED`, 32 bytes as hex) and this service is given only the public half.

- `CLAIM_PUBLIC_KEY`: the raw 32-byte Ed25519 public key as 64 hex characters.
- `CLAIM_PUBLIC_KEY_FILE`: optional path to a file holding the same hex or a PEM public key. If both are set they must name the same key, otherwise startup fails. An unreadable or malformed key also fails startup; a blank variable counts as unset.
- Startup logs `Engine claims are verified with Ed25519 key sha256:<16 hex>`, the fingerprint of the key in use, and never any key material.
- With neither set, startup logs a warning and `POST /game/missions/accept`, `POST /game/missions/complete`, `POST /game/missions/disembark`, `POST /game/charts/register-planet` `POST /game/charts/claim-system`, `POST /game/cargo/manifest`, `POST /game/cargo/sell`, `POST /game/npc/ransom`, `POST /game/npc/trade`, `POST /game/npc/rescue` and `POST /ship/upgrade` answer `503 { "error": "CLAIM_KEY_NOT_CONFIGURED" }` instead of rejecting every claim as a bad signature.
- System charts are verified under `EOTHA_SYSTEM_CHART_V2`: `POST /game/charts/claim-system` requires `systemKey.systemDigest` (base64 of the 32-byte SHA-256 of the system's planet survey hashes, in planet id order) beside the signed fields, and the signature must cover it. V1 keys without a digest are refused.
- `keys/public.pem` is the login key and is never used to verify claims, so a claim signed with the login key is refused with `403`.

In the cluster the seed comes from the Secret `eotha-claim-key` (key `seed`) and the public key from the ConfigMap `eotha-claim-pubkey` (key `public_key`). To derive the public key from a seed locally without printing the seed:

```bash
node -e "const {createPrivateKey,createPublicKey}=require('node:crypto');const seed=Buffer.from(process.env.RTSE_EXPLORATION_SEED,'hex');const k=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),seed]),format:'der',type:'pkcs8'});console.log(createPublicKey(k).export({format:'der',type:'spki'}).subarray(-32).toString('hex'))"
```

---

## RTSE Integration

1. The service signs JWTs using Ed25519 (`keys/private.pem`).
2. The corresponding public key (`keys/public.pem`) is mounted or configured in the Rust RTSE engine.
3. The RTSE engine verifies client JWT claims locally without issuing database lookups.
4. The same key is published at `/.well-known/jwks.json`, so the RTSE can later fetch it instead of pinning the PEM (not implemented in the RTSE yet).
5. In the other direction, the RTSE signs claims with a separate key whose public half is `CLAIM_PUBLIC_KEY` (see [Engine claim key](#engine-claim-key)).
