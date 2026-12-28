# Webhook Delivery Service — Phase 1

A production-style, multi-tenant webhook delivery service built phase by phase. The system is designed to ingest events over HTTP, fan them out to customer endpoints, sign every attempt, retry with jitter, dead-letter exhausted deliveries, and recover reliably from crashes or queue outages.

> **Phase 1 status:** foundation only. The repository currently contains the Next.js scaffold, PostgreSQL/Prisma schema and migration, Redis/BullMQ queue helpers, retry math, overdue-delivery sweeper, environment validation, demo seed, and unit/integration tests. Authentication, ingestion API, worker process, dashboard, and demo receiver are later phases.

## Repository layout

```text
webhook-delivery/
├── .github/workflows/ci.yml          # CI: lint, typecheck, tests, build
├── docs/deployment-connectivity.md   # Secure Vercel → Railway connectivity plan
├── prisma/
│   ├── migrations/20261228080403_init/migration.sql
│   ├── schema.prisma
│   └── seed.ts
├── src/
│   ├── app/                          # Next.js App Router scaffold
│   ├── generated/prisma/             # Generated client (gitignored)
│   └── lib/
│       ├── delivery/                 # job IDs, backoff, sweeper
│       ├── queue/                    # BullMQ queue configuration
│       ├── db.ts                     # Lazy app Prisma singleton
│       ├── demo-seed.ts              # Read-only demo tenant fixture
│       ├── env.ts                    # Zod environment validation
│       ├── prisma-client.ts          # Prisma 7 + @prisma/adapter-pg factory
│       └── redis.ts                  # ioredis connection helpers
├── tests/
│   ├── helpers/integration.ts
│   ├── integration/                  # Real PostgreSQL + Redis tests
│   └── unit/                         # Pure unit tests and RTL test
├── docker-compose.yml                # PostgreSQL 18 + Redis 8.10.5
├── jest.config.js                    # next/jest (SWC) setup
├── next.config.ts
├── package.json
├── prisma7.config.ts                 # Prisma 7 config (datasource URL, seed)
└── tsconfig.json
```

## Architecture (target system)

```text
Client ──HTTPS──▶ Next.js on Vercel (OAuth, dashboard, ingestion, demo receiver)
                         │
                         │ writes Event + Delivery rows (source of truth)
                         ▼
                  PostgreSQL 18 (Railway)
                         ▲
                         │ reads/updates delivery state
            ┌────────────┴─────────────┐
            │  Separate worker process  │──▶ HTTPS ──▶ Customer webhook endpoint
            │  (Railway)                │
            └────────────┬─────────────┘
                         │ BullMQ jobs
                         ▼
                  Redis 8.10 (Railway, private)
                         │
                  Large payloads / DLQ archives ──▶ Private S3 bucket
```

- **PostgreSQL is the source of truth.** Every Event, Delivery, DeliveryAttempt, and DeadLetter is durable before any queue job is created.
- **Redis/BullMQ only schedules work.** A job ID is deterministic, so a lost job can be recreated from a database row.
- **The worker is a separate long-running process**, not a Next.js route handler. It performs HTTP deliveries, retries, dead-lettering, auto-disable, and sweeper recovery.
- **S3** stores large payloads and dead-letter archives (later phase).

## Approved Phase 1 decisions

| Area | Decision |
| --- | --- |
| Job IDs | Shared helper `buildDeliveryJobId(deliveryId, runNumber)` returns `delivery-<deliveryId>-run-<runNumber>`. IDs must never contain `:`, because BullMQ uses `:` as its Redis key separator. |
| Retry budget | 8 total attempts. BullMQ `attempts: 1`; PostgreSQL `Delivery.attemptCount` is authoritative. |
| Backoff | Full jitter: `random(0, min(cap, base × 2^(n-1)))` after failed attempt `n`. Defaults: `base=30000ms`, `cap=3600000ms`. Ceilings after failures 1–7: `30s, 60s, 120s, 240s, 480s, 960s, 1920s`. |
| Retry scheduling | The worker persists the next `nextAttemptAt` and moves the job with BullMQ `moveToDelayed` + `DelayedError`, rather than relying on BullMQ's built-in retry counter. |
| Recovery | `Delivery.nextAttemptAt` is non-null with `@default(now())`. A committed delivery whose immediate enqueue fails is repaired by the sweeper. |
| Sweeper | Design: runs every 30s under a Redis leader lock, default 60s grace, keyset scan by `(nextAttemptAt, id)` in batches of 100. Only `PENDING`, non-demo, `ACTIVE`-endpoint deliveries qualify. Phase 1 implements the core scan/recovery function; the periodic leader-locked runner is wired into the worker in a later phase. |
| Sweeper job states | Missing job → add same deterministic ID. `completed`/`failed` retained job → remove, then re-add same ID. `waiting`/`delayed`/`active`/`waiting-children` → skip. |
| Endpoint states | `ACTIVE`, `DISABLED`, `AUTO_DISABLED` only. There is no `autoDisabled` boolean. Disabling never cancels existing deliveries. |
| Paused semantics | A delivery is paused (shown as `PENDING (paused)`) when `status = PENDING` and its endpoint is not `ACTIVE`. Queue depth counts `PENDING` deliveries for `ACTIVE` endpoints only. |
| Auto-disable | After 5 consecutive dead-lettered deliveries, set endpoint to `AUTO_DISABLED` and record `disabledAt`/`disabledReason`. Re-enabling is a transaction that resets state, reconciles the queue, and is only valid for `ACTIVE` endpoints for replay. |
| Dead-letter | A delivery becomes `DEAD_LETTER` only after exhausting attempts. Only one `OPEN` dead letter per delivery is allowed, enforced by a partial unique index. |
| Demo tenant | Each Better Auth user is a customer. Seeded `User.isDemo = true` powers read-only `/demo`; demo users/keys cannot mutate or ingest, and worker/sweeper skip demo rows. |
| Delivery contract | `X-Webhook-Id = Event.id`; fresh `X-Webhook-Timestamp` (Unix seconds) and `X-Webhook-Signature = v1=hex(HMAC-SHA256(secret, messageId + "." + timestamp + "." + rawBodyBytes))` per attempt; multiple `v1=` signatures during rotation overlap; timestamp skew limit ±300s checked before HMAC. |
| Idempotency | `POST /api/events` returns `202`; duplicate matching idempotency key/hash returns `202` with `Idempotent-Replayed: true`; differing hash returns `409`; cross-tenant access returns `404`. Max body 256 KiB; offload to S3 above 32 KiB. |
| Signing secrets | API keys shown once, stored as SHA-256 hash + prefix (`whk_`). Signing secrets (`whsec_`) encrypted with AES-256-GCM envelope. Rotation overlap default 24h, configurable including `0`. |
| SSRF / delivery safety | HTTPS-only URLs, no embedded credentials, DNS resolved and vetted at send time, private/loopback/link-local/CGNAT/metadata/multicast/reserved/IPv4-mapped IPv6 blocked, pinned lookup, no proxies or redirects, 5s timeout. Loopback allowed only when `NODE_ENV !== "production"` and `ALLOW_LOCALHOST_WEBHOOKS=true`. |
| Rate limits | Per-customer Redis token bucket: burst 10, refill 5 tokens/s; excess delays scheduling but never drops events. |
| Metrics definitions | Queue depth = `PENDING` for `ACTIVE`; paused count = `PENDING` for disabled endpoints; success rate = `SUCCEEDED / (SUCCEEDED + DEAD_LETTER)`; p95 over attempt `latencyMs`. |

The rest of this document covers only what is implemented in Phase 1.

## Prerequisites

- **Node.js 24 LTS** (CI pins `24.24.0`; `engines` accepts `>=24 <25`)
- **npm 11**
- **Docker Desktop** with Docker Compose v2

Pinned stack: Next.js `16.5.3`, React `19.3.1`, Tailwind CSS `4.3.5`, TypeScript `6.0.3`, ESLint `10.17.0`, Prisma / `@prisma/client` / `@prisma/adapter-pg` `7.10.1`, `pg` `8.23.1`, PostgreSQL `18`, Redis `8.10.5`, BullMQ `6.9.3`, ioredis `6.2.0`, Better Auth `1.7.32`, AWS SDK v3 `3.1197.0`, Zod `4.6.7`, Jest `30.5.2`, React Testing Library `16.3.3`.

## Quick start

Run these commands from `webhook-delivery/`.

### 1. Install dependencies

```bash
npm ci
```

`postinstall` runs `prisma generate`. `npm ci` uses the committed `package-lock.json`; if you are changing dependencies, use `npm install`.

### 2. Create your local environment file

PowerShell:

```powershell
Copy-Item .env.example .env
```

macOS/Linux/Git Bash:

```bash
cp .env.example .env
```

The local `.env` is gitignored and contains development-only credentials.

### 3. Start PostgreSQL 18 and Redis 8.10.5

```bash
npm run infra:up
docker compose ps
```

Both services must show `healthy`. Redis starts with a password, AOF persistence (`appendfsync everysec`), and `maxmemory-policy noeviction`.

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

Expected seed summary:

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

### 5. Run the web scaffold

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) — Phase 1 renders a static foundation summary. There are no auth or API routes yet.

## Environment variables

`src/lib/env.ts` validates and types all server-side configuration at process start. Invalid configuration fails with one readable error listing every bad variable.

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test`, or `production`. |
| `APP_URL` | `http://localhost:3000` | Must be `https://` in production. |
| `DATABASE_URL` | — (required) | `postgresql://` or `postgres://`. Local Docker URL in `.env.example`. |
| `DATABASE_POOL_MAX` | `5` | `pg` pool size per process. Use `3` on Vercel and `10` on the worker; see deployment doc. |
| `REDIS_URL` | — (required) | `redis://` or `rediss://`. Local Compose URL in `.env.example`. |
| `DELIVERY_MAX_ATTEMPTS` | `8` | Total attempts per run. |
| `DELIVERY_BACKOFF_BASE_MS` | `30000` | Base backoff ceiling. |
| `DELIVERY_BACKOFF_CAP_MS` | `3600000` | Maximum backoff ceiling; must be ≥ base. |
| `SWEEPER_INTERVAL_MS` | `30000` | Sweeper run interval. |
| `SWEEPER_STALENESS_GRACE_MS` | `60000` | Only rows overdue by at least this long are repaired. |
| `SWEEPER_BATCH_SIZE` | `100` | Keyset page size. |
| `WORKER_CONCURRENCY` | `10` | Worker HTTP delivery concurrency. |
| `WORKER_HEALTH_PORT` | `3001` | Worker health/bridge port for later phases. |
| `ENCRYPTION_KEY` | unset | Optional until Phase 2+; base64 32 bytes for AES-256-GCM. |
| `BETTER_AUTH_SECRET` | unset | Optional until Phase 2; min 32 chars. |
| `INTERNAL_ENQUEUE_SECRET` | unset | Optional until Phase 2+; min 32 chars; shared secret for the planned Vercel→worker enqueue bridge. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | unset | Phase 2 OAuth. |
| `AWS_REGION`, `S3_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | unset | Phase 6 S3 payload/archive storage. |

Empty optional secrets in `.env` are treated as absent.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start Next.js development server. |
| `npm run build` | Generate Prisma client, then build Next.js for production. |
| `npm run start` | Serve the production Next.js build. |
| `npm run lint` | ESLint 10 with Next.js core-web-vitals and TypeScript config. |
| `npm run typecheck` | Generate Next route types, then run `tsc --noEmit`. |
| `npm test` | Run every Jest test serially. |
| `npm run test:unit` | Run unit + RTL tests (no Docker required). |
| `npm run test:integration` | Run tests against real PostgreSQL and Redis (Docker required). |
| `npm run test:watch` | Jest watch mode. |
| `npm run db:generate` | Regenerate Prisma Client into `src/generated/prisma`. |
| `npm run db:migrate` | Create/apply development migrations (`prisma migrate dev`). |
| `npm run db:deploy` | Apply committed migrations (`prisma migrate deploy`). |
| `npm run db:seed` | Run the idempotent demo seed. |
| `npm run db:reset` | Drop, migrate, and reset the local database. |
| `npm run db:studio` | Open Prisma Studio. |
| `npm run infra:up` | Start PostgreSQL and Redis and wait for health checks. |
| `npm run infra:down` | Stop and remove the Compose containers. |
| `npm run infra:logs` | Follow container logs. |

## Data model

`prisma/schema.prisma` is the full multi-tenant schema for the project:

- **Better Auth 1.7.x models:** `User`, `Session`, `Account`, `Verification`. `User.isDemo` marks the read-only demo customer.
- **`ApiKey`:** hashed ingestion keys (`keyPrefix`, unique `keyHash`), optional revocation and last-used timestamps.
- **`Endpoint`:** URL, `EndpointStatus` (`ACTIVE`, `DISABLED`, `AUTO_DISABLED`), disabled metadata, and `consecutiveFailures`.
- **`EndpointSecret`:** versioned signing secrets (`secretCiphertext`), with non-null `expiresAt` during rotation overlap and null for the single current secret.
- **`DemoReceiver`:** one per demo user/endpoint, unique token, configurable behavior mode (`SUCCESS`, `FAIL`, `FAIL_ONCE`, `TIMEOUT`).
- **`Event`:** tenant-owned event with `(userId, idempotencyKey)` uniqueness, `requestHash`, and either inline `payload` or `payloadS3Key`.
- **`Delivery`:** one per `(eventId, endpointId)`, status, `runNumber`, `replayCount`, authoritative `attemptCount`, non-null `nextAttemptAt @default(now())`, and last error.
- **`DeliveryAttempt`:** immutable per-attempt log keyed by `(deliveryId, runNumber, attemptNumber)` with latency, response status, and failure reason.
- **`DeadLetter`:** one row per dead-lettered run, `OPEN` or `REPLAYED`, optional S3 archive key and replay audit fields.

`Delivery.status` and `DeliveryAttempt.status` are separate: a delivery can have failed attempts and still be `PENDING` while waiting for a retry.

The initial migration (`prisma/migrations/20261228080403_init/migration.sql`) adds database invariants that Prisma's schema language cannot express:

- `EndpointSecret_one_current_per_endpoint`: partial unique index for at most one secret with `expiresAt IS NULL` per endpoint.
- `DeadLetter_one_open_per_delivery`: partial unique index for at most one `OPEN` dead letter per delivery.
- `Event_payload_source_check`: payload is either inline or in S3, never both and never neither.
- `Event_payload_size_check`: payload size is between 1 byte and 262,144 bytes (256 KiB).
- Checks for non-negative endpoint failures, positive run/attempt numbers, non-negative delivery counters, latency ≥ 0, and response status between 100 and 599.

## Retry, queue, and sweeper behavior

### Deterministic BullMQ job IDs

`src/lib/delivery/job-id.ts` exports the only formatter used by enqueue/worker/sweeper:

```ts
buildDeliveryJobId(deliveryId, runNumber)
// => "delivery-<deliveryId>-run-<runNumber>"
```

It rejects empty IDs, IDs containing `:`, and non-positive/non-integer run numbers. BullMQ composes Redis keys such as `bull:webhook-delivery:<jobId>`; a colon in a custom job ID would corrupt that namespace layout.

### Retries without BullMQ attempts

`DELIVERY_JOB_OPTIONS` sets `attempts: 1`. One BullMQ activation corresponds to one HTTP attempt. After a failed attempt that still has budget remaining, the worker will persist `attemptCount`, `nextAttemptAt`, and `lastError` in PostgreSQL and reschedule via `moveToDelayed` + `DelayedError`. After the 8th failed attempt, the delivery becomes `DEAD_LETTER` and an `OPEN` dead letter is created. This keeps PostgreSQL authoritative even if Redis is lost.

`computeBackoffDelayMs(attemptNumber, { baseDelayMs, maxDelayMs }, random)` returns `floor(random() * min(cap, base × 2^(attemptNumber-1)))`. With defaults, the seven scheduled retry ceilings are `30s, 60s, 120s, 240s, 480s, 960s, 1920s`. Tests may override base/cap to short values such as `100`/`1000`.

### Commit first, enqueue second, sweep to repair

1. Ingest transaction commits Event + Delivery rows. PostgreSQL assigns `Delivery.nextAttemptAt = now()` by default.
2. The web process tries an immediate enqueue through the queue helper. If Redis is unavailable, the HTTP request still succeeds with `202`; no business data is rolled back.
3. When run by the worker's periodic sweeper (the periodic runner is wired in a later phase; the core function is in Phase 1), it scans overdue `PENDING` deliveries for non-demo users and `ACTIVE` endpoints, with `nextAttemptAt <= now - grace`.
4. For each candidate, the sweeper checks the deterministic job ID:
   - missing → enqueue
   - `completed` or `failed` retained job → remove it, then re-add the same ID
   - anything else (`waiting`, `delayed`, `active`, `waiting-children`) → leave it alone

The completed/failed branch matters because BullMQ ignores `add()` when a job with that ID is still retained for history. Page scans use keyset pagination over `(nextAttemptAt, id)` so equal timestamps cannot cause skipped or duplicated rows.

The sweeper never changes delivery business state or increments `attemptCount`. A PostgreSQL partial index `(status, nextAttemptAt, id)` supports the scan.

### Paused and demo rows

Disabling an endpoint does not cancel its existing deliveries. Those rows stay `PENDING` and are excluded from the sweeper because the endpoint is not `ACTIVE`; the dashboard labels them `PENDING (paused)`. Rows belonging to `User.isDemo = true` are also excluded, so seeded demo traffic never makes real outbound requests.

## Demo seed

`src/lib/demo-seed.ts` rebuilds the `demo-user` fixture in a single transaction:

- 3 endpoints: Orders webhook (`ACTIVE`), Partner CRM (`AUTO_DISABLED`, 5 consecutive dead letters), Legacy billing (`DISABLED`)
- 6 events across order/invoice/shipment types
- 18 deliveries (3 endpoints × 6 events): 1 active queued delivery, 7 paused deliveries, 5 dead-lettered CRM deliveries, 5 succeeded Orders deliveries
- 46 attempts (5×8 CRM attempts + 5 Orders successes + 1 Orders failed retry attempt)
- 5 open dead letters
- Demo receiver token `demo-receiver-orders-local` for the future demo endpoint

## Testing

```bash
npm run test:unit        # 38 tests: job ID, backoff, env, RTL homepage
npm run test:integration # 6 tests: sweeper recovery/job states + idempotent seed
npm test                 # both suites
```

Integration tests require PostgreSQL and Redis from Docker Compose and a valid `.env`. They are self-contained:

- They create uniquely named test tenants and delete them after each test.
- They run against a unique BullMQ prefix per test file and obliterate only that prefix.
- The sweeper test verifies:
  - enqueue failure after commit is recovered by the sweeper when the row becomes overdue;
  - retained `completed` and `failed` jobs are removed and re-added under the same deterministic ID;
  - paused, not-yet-overdue, and demo deliveries are skipped;
  - keyset pagination handles many deliveries with the same `nextAttemptAt`.
- The seed test verifies idempotency and the exact demo tenant counts/invariants.

The integration test uses a real BullMQ `Worker` with a separate Redis connection to move jobs into terminal states, so the test exercises BullMQ's actual duplicate-ID behavior rather than a mock.

## Verification checklist

Run from `webhook-delivery/` with Docker Compose running:

```bash
docker compose ps
docker compose exec -T redis redis-cli -a webhook-redis-dev CONFIG GET maxmemory-policy
docker compose exec -T redis redis-cli -a webhook-redis-dev CONFIG GET appendonly
npm run db:deploy
npm run db:seed
npm run db:seed          # second run proves idempotency
npm run lint
npm run typecheck
npm test
npm run build
```

Expected results:

- PostgreSQL and Redis containers are `healthy`.
- Redis reports `noeviction` and `appendonly yes`.
- `prisma migrate deploy` reports the initial migration applied (or already up to date).
- Both seed runs print the same summary counts.
- ESLint exits 0 with no warnings/errors.
- TypeScript exits 0.
- All unit and integration tests pass (currently 44 tests across 6 suites).
- Next.js production build completes and lists the static `/` route.

## Deployment connectivity

Production hosting plan:

- **Vercel** — Next.js web app, functions pinned to `iad1` (Washington, D.C.).
- **Railway Hobby** — PostgreSQL 18, Redis 8, and the separate worker process in Railway **US East**, ideally in one project/environment so private networking resolves.
- **AWS S3** — private `us-east-1` bucket for large payloads and DLQ archives (later phase).

Critical security decision: **Vercel never connects directly to Railway Redis.** Railway's default Redis speaks plain RESP and its public TCP proxy does not add TLS, so exposing it would put the Redis password and queue traffic on the internet in plaintext. Instead:

1. Vercel connects to Railway PostgreSQL through the **public TLS URL** with `sslmode=require` and a small `pg` pool (`DATABASE_POOL_MAX=3`).
2. Vercel never receives `REDIS_URL` or the Redis password.
3. The Railway worker connects to PostgreSQL and Redis over Railway **private networking** (`*.railway.internal`).
4. For immediate enqueue, Vercel calls an authenticated HTTPS internal-enqueue endpoint on the Railway worker (implemented in a later phase), protected by `INTERNAL_ENQUEUE_SECRET`. The worker enqueues into Redis using the shared deterministic job-ID helper. If that call fails, the 202 response still stands and the worker's sweeper recovers the delivery from PostgreSQL.

Full topology, TLS, credentials, connection-limit budgeting, region matching, and deployment checklist: [`docs/deployment-connectivity.md`](docs/deployment-connectivity.md).

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request:

1. Checkout and Node `24.24.0` setup with npm cache
2. `npm ci`
3. Copy `.env.example` to `.env`
4. Start PostgreSQL 18 and Redis 8.10.5 via Docker Compose and wait for health
5. Assert Redis `maxmemory-policy=noeviction` and `appendonly=yes`
6. Apply migrations and run the seed
7. Lint, typecheck, run all tests, and build for production

## Phase boundary

Phase 1 ends here. Not yet implemented: Better Auth routes and session UI, API key creation/rotation, endpoint CRUD, `POST /api/events`, worker delivery loop and signing, dead-letter replay, auto-disable transitions, demo receiver routes, S3 offload, k6 load tests, and the worker enqueue bridge. Those arrive in later phases and will reuse the contracts and helpers established here.
