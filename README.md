# Webhook Delivery Service — Phase 2

A production-style, multi-tenant webhook delivery service built phase by phase. Customers authenticate with OAuth, manage endpoints and API keys, and will ingest events that are fanned out, signed, retried with jitter, dead-lettered, and replayed.

> **Phase 2 status:** OAuth sign-in (GitHub and Google via Better Auth + Prisma adapter), dashboard shell, API key create/list/revoke, endpoint CRUD, URL safety validation, AES-256-GCM signing-secret storage and rotation, and the PostgreSQL outbox column (`Delivery.enqueuedAt`) are implemented and tested. **Vercel is PostgreSQL-only:** the web app has no Redis env setting or Redis client. The worker outbox dispatcher (about 1s poll), periodic sweeper runner, HTTP delivery loop, event ingestion API, replay, auto-disable transitions, demo receiver, S3, and k6 tests arrive in later phases.

## Repository layout

```text
webhook-delivery/
├── .github/workflows/ci.yml          # CI: migrate, seed, lint, typecheck, tests, build
├── docs/deployment-connectivity.md   # Secure Vercel + Railway connectivity and outbox design
├── prisma/
│   ├── migrations/
│   │   ├── 20261228080403_init/migration.sql
│   │   └── 20261228100000_phase2_outbox_auth_endpoints/migration.sql
│   ├── schema.prisma
│   └── seed.ts
├── src/
│   ├── app/
│   │   ├── api/auth/[...all]/route.ts        # Better Auth handler
│   │   ├── api/api-keys/…                    # list/create, revoke
│   │   ├── api/endpoints/…                   # CRUD, disable, enable, rotate secret
│   │   ├── dashboard/…                       # protected overview, endpoints, API keys
│   │   ├── sign-in/page.tsx                  # OAuth sign-in
│   │   └── page.tsx                          # public landing page
│   ├── components/                           # client managers and auth UI
│   ├── generated/prisma/                     # generated client (gitignored)
│   ├── lib/
│   │   ├── api/route.ts                      # auth wrapper, JSON errors
│   │   ├── crypto/secrets.ts                 # whk_ keys, whsec_ AES-256-GCM envelope
│   │   ├── delivery/                         # job IDs and full-jitter backoff (pure)
│   │   ├── endpoints/                        # Zod schemas + endpoint service
│   │   ├── security/webhook-url.ts           # creation-time URL/SSRF validation
│   │   ├── api-keys.ts, auth.ts, auth-client.ts, auth-session.ts
│   │   ├── env.ts                            # web schema + worker-only parseWorkerEnv()
│   │   ├── db.ts, prisma-client.ts           # lazy Prisma 7 + pg adapter
│   │   └── demo-seed.ts                      # read-only demo tenant fixture
│   └── worker/                               # WORKER ONLY — never imported by src/app
│       ├── queue.ts                          # BullMQ queue + deterministic enqueue
│       ├── redis.ts                          # ioredis connection helper
│       └── sweeper.ts                        # overdue/lost job recovery core
├── tests/
│   ├── helpers/integration.ts
│   ├── integration/                          # real PostgreSQL + Redis tests
│   └── unit/                                 # pure helpers + RTL homepage test
├── docker-compose.yml                        # PostgreSQL 18 + Redis 8.10.5
├── jest.config.js
├── package.json
├── prisma7.config.ts
└── tsconfig.json
```

## Architecture (target system)

```text
Client ──HTTPS──▶ Next.js on Vercel (OAuth, dashboard, API keys, endpoints)
                         │
                         │ writes Event + Delivery rows (enqueuedAt = null)
                         │ PostgreSQL only; NO Redis client, NO bridge
                         ▼
                  PostgreSQL 18 (Railway)
                         ▲
                         │ outbox dispatcher (~1s) + sweeper + delivery state
            ┌────────────┴─────────────┐
            │ Separate worker (Railway)│──HTTPS──▶ Customer webhook endpoint
            └────────────┬─────────────┘
                         │ BullMQ jobs (private network)
                         ▼
                  Redis 8.10 (Railway, private)
                         │
                  Large payloads / DLQ archives ──▶ Private S3 bucket
```

- **PostgreSQL is the source of truth.** Events and deliveries are durable before Redis sees anything.
- **Vercel never touches Redis.** It writes PostgreSQL only. `REDIS_URL` is not part of the web environment schema, and `src/worker/` is not imported by any web route.
- **The worker owns Redis.** A future outbox dispatcher polls due `PENDING` deliveries with `enqueuedAt IS NULL` about every second and enqueues them using deterministic job IDs. The sweeper repairs lost jobs. The worker also performs HTTP deliveries, retries, dead-lettering, auto-disable, and rate limiting of outbound scheduling.
- **S3** stores large payloads and dead-letter archives (later phase).

## Approved decisions

| Area | Decision |
| --- | --- |
| Web → persistence | Vercel writes **PostgreSQL only**. No Vercel Redis, no health check that pings Redis, no demo-receiver Redis deduplication (use PostgreSQL uniqueness/state), and no HTTPS enqueue bridge. |
| Worker outbox | Worker dispatcher runs about every **1s** and enqueues due `PENDING` deliveries with `enqueuedAt = null` whose endpoint is `ACTIVE` and owner is non-demo. Ingest, replay, and re-enable leave `enqueuedAt = null`. Built in the worker phase. |
| Sweeper | Kept for lost jobs. Runs every 30s under a Redis leader lock, default 60s grace, keyset scan by `(nextAttemptAt, id)` in batches of 100. Only `PENDING`, non-demo, `ACTIVE`-endpoint rows qualify. Missing job → add same deterministic ID; `completed`/`failed` retained job → remove then re-add; waiting/delayed/active/waiting-children → skip. |
| Job IDs | `buildDeliveryJobId(deliveryId, runNumber)` returns `delivery-<deliveryId>-run-<runNumber>`; never contains `:` (BullMQ Redis key separator). |
| Retry budget | 8 total attempts. BullMQ `attempts: 1`; PostgreSQL `Delivery.attemptCount` is authoritative. |
| Backoff | Full jitter: `random(0, min(cap, base × 2^(n-1)))` after failed attempt `n`. Defaults `base=30000ms`, `cap=3600000ms`. Ceilings after failures 1–7: `30s, 60s, 120s, 240s, 480s, 960s, 1920s`. |
| Retry scheduling | Worker persists `nextAttemptAt` and uses BullMQ `moveToDelayed` + `DelayedError`; BullMQ `attempts` stays 1. |
| Endpoint states | `ACTIVE`, `DISABLED`, `AUTO_DISABLED` only (no `autoDisabled` boolean). Disabling never cancels deliveries; disabled-endpoint rows are paused (`PENDING (paused)`). |
| Auto-disable / re-enable | Auto-disable after 5 consecutive dead-lettered deliveries (worker phase). Re-enable is a transaction resetting `status`, failures, and disabled metadata; Phase 2 also sets pending deliveries for that endpoint to `enqueuedAt = null` so the worker outbox resumes them. Replay is only for `ACTIVE` endpoints. |
| Delivery contract | `X-Webhook-Id = Event.id`; fresh `X-Webhook-Timestamp` Unix seconds and `X-Webhook-Signature = v1=hex(HMAC-SHA256(secret, messageId + "." + timestamp + "." + rawBodyBytes))` per attempt; multiple `v1=` signatures during overlap; timestamp ±300s checked before HMAC. |
| API keys | `whk_` + 32 random bytes (base64url). Shown once; stored as SHA-256 hex (`keyHash`, unique) + 12-char display prefix. Revocation is immediate. |
| Signing secrets | `whsec_` + 32 random bytes (base64url). Stored AES-256-GCM with random 96-bit IV and 128-bit tag in a versioned envelope. Rotation overlap defaults to 24h (`SIGNING_SECRET_OVERLAP_HOURS`), configurable including `0`. |
| Idempotency | `POST /api/events` (later phase) returns `202`; duplicate matching key/hash returns `202` + `Idempotent-Replayed: true`; differing hash returns `409`; cross-tenant access returns `404`; max body 256 KiB; S3 offload above 32 KiB. |
| SSRF / delivery safety | Creation-time rejects non-HTTPS, credentials, fragments, private/loopback/link-local/CGNAT/metadata/multicast/reserved/IPv4-mapped IPv6, and private hostnames. Send-time DNS resolution and pinned lookup happen in the worker. Loopback allowed only when `NODE_ENV !== "production"` and `ALLOW_LOCALHOST_WEBHOOKS=true`. No proxies or redirects; 5s timeout later. |
| Rate limits | Per-customer Redis token bucket (burst 10, refill 5 tokens/s) delays scheduling but never drops events; implemented worker-side because Vercel has no Redis access. |
| Metrics | Queue depth = `PENDING` for `ACTIVE`; paused count = `PENDING` for disabled endpoints; success rate = `SUCCEEDED / (SUCCEEDED + DEAD_LETTER)`; p95 over attempt `latencyMs`. |

## Phase 2 features

### OAuth and sessions

- Better Auth `1.7.32` with the Prisma adapter (`provider: "postgresql"`).
- GitHub and Google providers are enabled only when both client ID and secret are present; env validation rejects a half-configured pair.
- Handler at `/api/auth/[...all]`; browser client in `src/lib/auth-client.ts`.
- `/sign-in` renders configured providers. `/dashboard/*` server components call `requireDashboardUser()` and redirect to `/sign-in` when unauthenticated.
- OAuth callback URLs (local):
  - GitHub: `http://localhost:3000/api/auth/callback/github`
  - Google: `http://localhost:3000/api/auth/callback/google`
- Better Auth creates the user/session/account rows. `User.isDemo` is read from PostgreSQL; demo users are blocked from mutation services and a `session.create.before` hook refuses to issue a session for a demo user.
- Sign out is handled by the dashboard header client button.

### API keys

- Dashboard page `/dashboard/api-keys` and API routes:
  - `GET /api/api-keys` — list safe fields (id, name, prefix, lastUsedAt, revokedAt, createdAt).
  - `POST /api/api-keys` — `{ "name": "Production" }` → `201 { apiKey, secret }`; secret is shown once.
  - `POST /api/api-keys/:id/revoke` — sets `revokedAt`; repeat revoke returns `409`; cross-tenant IDs return `404`.
- `authenticateApiKey()` (for Phase 3 ingestion) accepts `Authorization: Bearer whk_...`, rejects revoked/demo/unknown keys with `null`, and updates `lastUsedAt`.

### Endpoints and signing secrets

- Dashboard page `/dashboard/endpoints`; every query is scoped by `userId`, and cross-tenant IDs return `404`.
- API routes:
  - `GET /api/endpoints`, `POST /api/endpoints` → create active endpoint + first `whsec_` secret (returned once).
  - `GET /api/endpoints/:id`, `PATCH /api/endpoints/:id` → name and/or URL update.
  - `POST /api/endpoints/:id/disable` → `DISABLED`, records `disabledAt`/`disabledReason`; pending deliveries are untouched.
  - `POST /api/endpoints/:id/enable` → transaction sets `ACTIVE`, clears disabled fields, resets `consecutiveFailures` to `0`, and sets `enqueuedAt = null` on all `PENDING` deliveries for that endpoint. No Redis call is made; the future outbox dispatcher picks them up.
  - `POST /api/endpoints/:id/secrets/rotate` → retires old current secret at `now + overlap` (or `now` when overlap is `0`), creates a new current secret, returns the new secret once.
- Creation-time URL validation (`src/lib/security/webhook-url.ts`):
  - HTTPS only; no embedded username/password; no URL fragment; max 2048 chars.
  - Blocks literal IPv4 private/loopback/CGNAT/link-local/metadata/multicast/reserved/test-net ranges and IPv6 loopback/link-local/unique-local/multicast/documentation/IPv4-mapped/NAT64/6to4/Teredo forms.
  - Blocks `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.lan`, `*.home`, `*.home.arpa`, single-label hostnames.
  - Loopback targets (`localhost`, `127.0.0.1`, `[::1]`) allowed only when non-production **and** `ALLOW_LOCALHOST_WEBHOOKS=true`; production rejects enabling the flag.
  - This is the first line of defense; the worker must still resolve DNS and vet/pin discovered addresses at send time.
- Secret storage envelope (`src/lib/crypto/secrets.ts`): `version(1) || IV(12) || authTag(16) || ciphertext`, AES-256-GCM with a constant AAD, key from base64 32-byte `ENCRYPTION_KEY`. Tampering, wrong key, malformed envelopes, or wrong version fail closed.

### PostgreSQL outbox change

- Migration `20261228100000_phase2_outbox_auth_endpoints` adds nullable `Delivery.enqueuedAt` and partial index `Delivery_outbox_due_idx` on `(nextAttemptAt, id) WHERE enqueuedAt IS NULL AND status = 'PENDING'`.
- `enqueuedAt = null` means "not yet handed to BullMQ by the worker dispatcher". Ingest, replay, and re-enable always write/leave null. The worker dispatcher and marking `enqueuedAt` are built in the worker phase; Phase 2 only implements the column and the re-enable reset.

## Prerequisites

- **Node.js 24 LTS** (CI pins `24.24.0`; `engines` accepts `>=24 <25`)
- **npm 11**
- **Docker Desktop** with Docker Compose v2 (local PostgreSQL/Redis; not needed for web-only production)

Pinned stack: Next.js `16.5.3`, React `19.3.1`, Tailwind CSS `4.3.5`, TypeScript `6.0.3`, ESLint `9.39.5` (pinned for `eslint-config-next` peer compatibility), Prisma / `@prisma/client` / `@prisma/adapter-pg` `7.10.1`, `pg` `8.23.1`, PostgreSQL `18`, Redis `8.10.5`, BullMQ `6.9.3`, ioredis `6.2.0`, Better Auth `1.7.32`, AWS SDK v3 `3.1197.0`, Zod `4.6.7`, Jest `30.5.2`, React Testing Library `16.3.3`.

## Quick start

Run from `webhook-delivery/`.

### 1. Install dependencies

```bash
npm ci
```

`postinstall` runs `prisma generate`. Use `npm install` when intentionally changing dependencies.

### 2. Create your local environment file

PowerShell:

```powershell
Copy-Item .env.example .env
```

macOS/Linux/Git Bash:

```bash
cp .env.example .env
```

`.env.example` now includes local development placeholders for the required `ENCRYPTION_KEY` and `BETTER_AUTH_SECRET`. Replace both with high-entropy values (`openssl rand -base64 32` and `openssl rand -hex 32`) in any shared/production environment.

Add GitHub and/or Google OAuth credentials to `.env` to test real sign-in locally (see [OAuth manual verification](#oauth-manual-verification)). Without them, `/sign-in` explains that no provider is configured; the automated tests inject fake provider credentials to verify OAuth redirect construction.

### 3. Start PostgreSQL 18 and Redis 8.10.5

```bash
npm run infra:up
docker compose ps
```

Both services should show `healthy`. Redis starts with a password, AOF persistence (`appendfsync everysec`), and `maxmemory-policy noeviction`. Redis is only used by integration tests and the future worker.

Verify Redis settings:

```bash
docker compose exec -T redis redis-cli -a webhook-redis-dev CONFIG GET maxmemory-policy
docker compose exec -T redis redis-cli -a webhook-redis-dev CONFIG GET appendonly
```

Expected values: `noeviction` and `yes`.

### 4. Apply migrations and seed the demo tenant

```bash
npm run db:deploy
npm run db:seed
```

Two migrations are applied: the initial schema and the Phase 2 `Delivery.enqueuedAt` outbox migration. Seed summary:

```json
{
  "userId": "demo-user",
  "endpointCount": 3,
  "eventCount": 6,
  "deliveryCount": 18,
  "attemptCount": 46,
  "deadLetterCount": 5,
  "activeQueueDepth": 1,
  "pausedCount": 7
}
```

The seed is idempotent and only replaces rows owned by `demo-user`.

### 5. Run the web app

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). `/` is the landing page; `/sign-in` starts OAuth; `/dashboard`, `/dashboard/endpoints`, and `/dashboard/api-keys` require a session.

> **Note on `npm run start`:** `next start` forces `NODE_ENV=production`, while `.env.example` sets `APP_URL=http://localhost:3000` for local development. Environment validation will deliberately fail with `APP_URL: must use https:// in production` unless you override `APP_URL=https://localhost:3000` for that smoke run (or just use `npm run dev` locally). Browser smoke checks with that override expect `/` 200, `/sign-in` 200 explaining provider setup, `/dashboard` 307 to `/sign-in`, `/api/endpoints` 401, and `/api/auth/get-session` 200 `null`.

### OAuth manual verification

1. Create a GitHub OAuth App with homepage `http://localhost:3000` and authorization callback URL `http://localhost:3000/api/auth/callback/github`.
2. Create a Google OAuth Web client with authorized JavaScript origin `http://localhost:3000` and redirect URI `http://localhost:3000/api/auth/callback/google`.
3. Set the client ID and secret pairs in `.env`:
   ```bash
   GITHUB_CLIENT_ID=...
   GITHUB_CLIENT_SECRET=...
   GOOGLE_CLIENT_ID=...
   GOOGLE_CLIENT_SECRET=...
   ```
4. Restart `npm run dev`, open `/sign-in`, click **Continue with GitHub** or **Continue with Google**, authorize, and confirm you land on `/dashboard` with your name/email.
5. Confirm anonymous access:
   - Opening `/dashboard` in a private window redirects to `/sign-in`.
   - `curl -i http://localhost:3000/api/endpoints` returns `401` with `{"error":{"code":"unauthorized","message":"Authentication required."}}`.
6. In the dashboard, create an API key (copy when shown), create an endpoint (copy the `whsec_` secret), edit it, disable/enable it, and rotate its secret. Reload and confirm the secret is never shown again and only the prefix remains for API keys.
7. Sign out; confirm `/dashboard` redirects back to `/sign-in`.

## Environment variables

`src/lib/env.ts` exports two parsers:

- `parseEnv()` / `getServerEnv()` — web/API schema. It **does not include `REDIS_URL`** and never imports Redis.
- `parseWorkerEnv()` — worker-only schema; requires `REDIS_URL` and validates the same shared variables.

| Variable | Default | Web/API | Worker | Notes |
| --- | --- | --- | --- | --- |
| `NODE_ENV` | `development` | yes | yes | `development`, `test`, or `production`. |
| `APP_URL` | `http://localhost:3000` | yes | yes | Must be `https://` in production; Better Auth `baseURL` and trusted origin. |
| `DATABASE_URL` | — (required) | yes | yes | `postgresql://` or `postgres://`. Public TLS URL on Vercel, private URL on worker. |
| `DATABASE_POOL_MAX` | `5` | yes | yes | `5` local, `3` on Vercel, `10` on worker. |
| `REDIS_URL` | — (worker required) | **ignored/absent** | required | Worker only; never set on Vercel. |
| `BETTER_AUTH_SECRET` | — (required) | yes | ignored | Min 32 chars; signs Better Auth sessions. |
| `ENCRYPTION_KEY` | — (required) | yes | yes | Base64 32-byte AES-256-GCM key; web encrypts new secrets, worker decrypts later. |
| `SIGNING_SECRET_OVERLAP_HOURS` | `24` | yes | yes | Integer `0`–`720`; `0` means old secret expires immediately. |
| `ALLOW_LOCALHOST_WEBHOOKS` | `false` | yes | yes | `"true"`/`"false"`; must be false in production. |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | unset | yes | no | Optional OAuth pair; both or neither. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | unset | yes | no | Optional OAuth pair; both or neither. |
| `DELIVERY_MAX_ATTEMPTS` | `8` | ignored | yes | Total attempts per run. |
| `DELIVERY_BACKOFF_BASE_MS` | `30000` | ignored | yes | Base backoff ceiling. |
| `DELIVERY_BACKOFF_CAP_MS` | `3600000` | ignored | yes | Maximum backoff ceiling; ≥ base. |
| `SWEEPER_INTERVAL_MS` | `30000` | ignored | yes | Sweeper interval. |
| `SWEEPER_STALENESS_GRACE_MS` | `60000` | ignored | yes | Overdue grace before repair. |
| `SWEEPER_BATCH_SIZE` | `100` | ignored | yes | Keyset page size. |
| `WORKER_CONCURRENCY` | `10` | ignored | yes | Delivery concurrency (worker phase). |
| `WORKER_HEALTH_PORT` | `3001` | ignored | yes | Worker health port (worker phase). |
| `AWS_REGION`, `S3_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | unset | no | yes later | Phase 6 private S3 payload/archive storage. |

## API response conventions

- Success responses return JSON objects such as `{ apiKeys }`, `{ apiKey, secret }`, `{ endpoints }`, `{ endpoint }`, or `{ endpoint, signingSecret, secretId, overlapUntil }`.
- Errors always use `{ "error": { "code": "...", "message": "..." } }`.
- `400` invalid JSON, `401` unauthenticated, `403` demo read-only, `404` missing or cross-tenant resource, `409` conflict (revoked API key), `413` oversized management body, `422` validation error, `500` unexpected error with no internals leaked.
- Management JSON bodies are limited to 16 KiB.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start Next.js development server. |
| `npm run build` | Generate Prisma client, then build Next.js for production. |
| `npm run start` | Serve the production build. |
| `npm run lint` | ESLint 9.39.5 with Next.js core-web-vitals and TypeScript config. |
| `npm run typecheck` | Generate Next route types, then run `tsc --noEmit`. |
| `npm test` | Run every Jest test serially (Node `--experimental-vm-modules` for Better Auth ESM). |
| `npm run test:unit` | Unit + RTL tests (no Docker required). |
| `npm run test:integration` | Real PostgreSQL + Redis tests (Docker required). |
| `npm run db:deploy` | Apply committed migrations. |
| `npm run db:seed` | Run the idempotent demo seed. |
| `npm run db:migrate` / `db:reset` / `db:studio` | Prisma development helpers. |
| `npm run infra:up` / `down` / `logs` | Local PostgreSQL + Redis Compose helpers. |

Jest runs through `node --experimental-vm-modules node_modules/jest/bin/jest.js`. Better Auth ships ESM; on Node 24 this flag exposes the VM module APIs Jest uses to load ESM through native `require(esm)`. Prisma's generated client remains CJS (`moduleFormat = "cjs"`).

## Data model changes in Phase 2

- `Delivery.enqueuedAt DateTime?` — outbox dispatch marker. `null` means not yet enqueued by the worker dispatcher. Partial index `Delivery_outbox_due_idx` on `(nextAttemptAt, id) WHERE enqueuedAt IS NULL AND status = 'PENDING'`.
- Everything else from Phase 1 remains: Better Auth models, `ApiKey` (hash + prefix, revocation), `Endpoint` statuses, `EndpointSecret` (unique current via partial index), `DemoReceiver`, `Event`, `Delivery`, `DeliveryAttempt`, `DeadLetter`, plus the initial migration's check constraints and partial unique indexes.

The initial migration also enforces: one current secret per endpoint, one `OPEN` dead letter per delivery, payload source/size checks (1 byte–256 KiB), non-negative failures/latency, positive run/attempt numbers, and valid HTTP status ranges.

## Outbox, retry, and sweeper behavior

### Postgres-first outbox flow

1. Ingest transaction (later phase) commits `Event` + `Delivery` rows with `enqueuedAt = null` and `nextAttemptAt = now()`. Replay and re-enable also leave/reset `enqueuedAt = null`.
2. The **web app stops there**. It returns success without any Redis or worker call.
3. The worker's outbox dispatcher (worker phase) polls about once per second for due `PENDING` deliveries with `enqueuedAt IS NULL`, an `ACTIVE` endpoint, and a non-demo owner. It adds each with its deterministic job ID and marks `enqueuedAt` after a successful add. A failed add remains null and is retried on the next tick.
4. The worker's sweeper (core in `src/worker/sweeper.ts`; periodic leader-locked runner later) scans overdue rows (`nextAttemptAt <= now - grace`). Missing jobs are added with the same deterministic ID; retained `completed`/`failed` jobs are removed and re-added; all other states are skipped.
5. Disabled endpoints and demo rows are skipped. Pausing keeps pending rows intact; re-enabling resets `enqueuedAt = null` so the dispatcher resumes them.

Deterministic job ID:

```ts
buildDeliveryJobId(deliveryId, runNumber)
// => "delivery-<deliveryId>-run-<runNumber>"
```

It rejects empty IDs, IDs containing `:`, and non-positive/non-integer run numbers.

`computeBackoffDelayMs(attemptNumber, { baseDelayMs, maxDelayMs }, random)` returns `floor(random() * min(cap, base × 2^(attemptNumber-1)))`. With defaults, the seven scheduled retry ceilings are `30s, 60s, 120s, 240s, 480s, 960s, 1920s`.

### Worker-only Redis modules

- `src/worker/redis.ts` — `createRedisConnection(redisUrl)` with `maxRetriesPerRequest: null`.
- `src/worker/queue.ts` — BullMQ queue name/options and `enqueueDeliveryJob`.
- `src/worker/sweeper.ts` — `sweepOverdueDeliveries`.
- The built Next.js server contains no `ioredis`/`bullmq` imports and no `REDIS_URL` setting.

## Dependency and audit notes

- **ESLint pinned to `9.39.5`** so `eslint-config-next@16.5.3` peer requirements are satisfied (`npm ci` reports no peer dependency warnings; npm does print an upstream deprecation notice for ESLint 9).
- Safe npm `overrides` were added after `npm audit`; nothing was fixed with `--force`:
  - `effect` `3.20.0 → 3.22.6`: fixes **high** ReDoS GHSA-7589-6fvf-x4pw in `@prisma/config`/`prisma` (patched within 3.x).
  - `mysql2` `3.24.4 → 3.27.0`: fixes **high** SQL injection under `NO_BACKSLASH_ESCAPES` pulled in by `prisma` and `better-auth`; this PostgreSQL-only app never invokes mysql2.
  - `jsdom` `26.1.0 → 27.4.0` and `parse5` `7.3.0 → 8.1.1`: fixes **high** parse5 issues in the dev/test DOM environment (`jest-environment-jsdom`, `jsdom`, `@types/jsdom`); all unit/RTL tests pass.
- `npm audit --omit=dev` now reports **0 vulnerabilities**. Full `npm audit` reports only **moderate, dev-only** `glob`/`minimatch` findings through Jest 30.5.2; `npm audit fix --force` would downgrade Jest to `30.4.2` (breaking, pinned version), so it was deliberately not applied.

## Testing

```bash
npm run test:unit        # 87 tests: job ID, backoff, env, crypto, webhook URL, RTL homepage
npm run test:integration # 16 tests: sweeper, seed, API keys, endpoints, OAuth routes
npm test                 # 103 tests across 11 suites
```

Integration tests require PostgreSQL and Redis from Docker Compose and a valid `.env` (including the Phase 2 secrets). They use real Prisma/PostgreSQL, real Redis/BullMQ in the sweeper tests, and unique test users that are cleaned up after each test:

- `tests/integration/sweeper.test.ts` — enqueue-failure recovery, retained terminal job replacement, skip states, keyset pagination (real BullMQ worker).
- `tests/integration/seed.test.ts` — demo seed idempotency and counts.
- `tests/integration/api-keys.test.ts` — show-once secret, hash/prefix storage, authentication/`lastUsedAt`, revocation, validation, cross-tenant 404, demo read-only.
- `tests/integration/endpoints.test.ts` — encrypted current secret, tenant isolation, URL validation and loopback rules, update/disable/enable with outbox reset, rotation overlap 24h and 0h, demo read-only.
- `tests/integration/auth.test.ts` — Better Auth Prisma adapter init, anonymous session null, GitHub/Google OAuth redirect construction, Next route handler, API 401 guard.

## Verification checklist

Run from `webhook-delivery/` with Docker Compose running:

```bash
npm ci
npm run db:deploy
npm run db:seed
npm run db:seed          # second run proves idempotency
npm run lint
npm run typecheck
npm test
npm run build
npm audit --omit=dev
```

Expected results:

- `npm ci` completes without peer dependency warnings.
- Both migrations are applied or up to date; both seed runs print identical summaries.
- ESLint, TypeScript, and production build exit 0. Build route table includes `/`, `/sign-in`, `/dashboard`, `/dashboard/endpoints`, `/dashboard/api-keys`, `/api/auth/[...all]`, `/api/api-keys` (+ revoke), and `/api/endpoints` (+ id, disable, enable, secrets/rotate).
- All 103 tests across 11 suites pass.
- `npm audit --omit=dev` reports `found 0 vulnerabilities`.
- Next.js web output does not import `ioredis`/`bullmq` or read `REDIS_URL`.

## Deployment connectivity

Production plan:

- **Vercel** — Next.js web app pinned to `iad1` (Washington, D.C.); PostgreSQL-only.
- **Railway Hobby** — PostgreSQL 18, Redis 8, and the separate worker in Railway US East, ideally one project/environment so private `.railway.internal` DNS works.
- **AWS S3** — private `us-east-1` bucket for large payloads and DLQ archives (later phase).

Critical rules:

1. Vercel connects to Railway PostgreSQL over the **public TLS URL** (`sslmode=require`) with `DATABASE_POOL_MAX=3`.
2. Vercel has **no `REDIS_URL`, no Redis client, no worker bridge, no Redis health check, and no Redis demo dedupe**. Demo receiver dedupe will use PostgreSQL uniqueness/state.
3. Railway worker connects to PostgreSQL and Redis over private networking; `parseWorkerEnv()` requires `REDIS_URL`.
4. Vercel only writes Event/Delivery rows. The worker's about-1s outbox dispatcher (worker phase) enqueues due `enqueuedAt IS NULL` `PENDING` rows for `ACTIVE`, non-demo endpoints; the sweeper repairs lost jobs.

Full topology, TLS, credentials, connection budgets, Redis configuration, outbox design, and deployment checklist: [`docs/deployment-connectivity.md`](docs/deployment-connectivity.md).

## Continuous integration

`.github/workflows/ci.yml` runs on push and pull request:

1. Checkout and Node `24.24.0` with npm cache
2. `npm ci`
3. Copy `.env.example` to `.env`
4. Start PostgreSQL 18 and Redis 8.10.5 via Docker Compose and wait for health
5. Assert Redis `maxmemory-policy=noeviction` and `appendonly=yes`
6. Apply migrations and seed
7. Lint, typecheck, run all tests, and build for production

## Phase boundary

Phase 2 ends here. Implemented: Better Auth OAuth, session-protected dashboard, API key create/list/revoke, endpoint CRUD, URL safety validation, AES-256-GCM signing secrets with rotation overlap, outbox column/migration, Redis-free web boundary.

Not yet implemented: `POST /api/events` ingestion, S3 payload offload, worker outbox dispatcher runner (about 1s), BullMQ delivery worker, HMAC signing/send-time SSRF pinning, retry scheduling, dead-letter creation/replay, automatic 5-failure auto-disable transition, periodic leader-locked sweeper runner, demo receiver, metrics endpoints, k6 load tests.
