# Webhook Delivery Service

A multi-tenant webhook delivery service: authenticate with OAuth, manage signed endpoints and ingestion API keys, ingest events durably into PostgreSQL, and deliver them through a separate BullMQ worker with retries, dead-letter replay, and a read-only demo dashboard.

> **Live link:** `https://REPLACE-WITH-YOUR-DEPLOYED-URL` (placeholder — replace after deployment)

The web app is PostgreSQL-only for queueing. It never connects to Redis and never calls the worker directly. A separate worker owns Redis, the outbox dispatcher, HTTP delivery, retries, archiving, and cleanup.

## Screenshots

Desktop views of the dashboard UI.

### Overview

[![Delivery overview dashboard with summary cards, delivery volume, and success vs failure charts](docs/screenshots/overview.png)](docs/screenshots/overview.png)

| Endpoints | Deliveries & attempts |
| :---: | :---: |
| [![Endpoints page with create form and local demo endpoint](docs/screenshots/endpoints.png)](docs/screenshots/endpoints.png) | [![Deliveries page with filters and delivery history](docs/screenshots/deliveries.png)](docs/screenshots/deliveries.png) |
| **Dead-letter queue** | **API keys** |
| [![Dead-letter queue page showing no open dead letters](docs/screenshots/dead-letters.png)](docs/screenshots/dead-letters.png) | [![API keys page with create form and one active key](docs/screenshots/api-keys.png)](docs/screenshots/api-keys.png) |

## Working features

- **Accounts and sessions:** Better Auth OAuth with GitHub and Google (when both client credentials for a provider are configured), verified-email account linking, Prisma-backed sessions, and Origin checks on session mutations.
- **Tenant isolation:** API keys, endpoints, deliveries, dead letters, and metrics are scoped to the signed-in user. Cross-tenant resource IDs return `404`.
- **API keys:** `whk_` keys are shown once, stored as a SHA-256 hash plus a short display prefix, and can be revoked immediately. Keys authenticate `POST /api/events`.
- **Endpoints and signing secrets:** Create HTTPS endpoints, edit name/URL/event-type subscriptions, disable/enable endpoints, and rotate `whsec_` secrets with a configurable overlap window. Secrets are stored with AES-256-GCM. Disabling an endpoint pauses its pending deliveries without deleting them.
- **Event ingestion:** `POST /api/events` authenticates a bearer API key, validates the JSON body with Zod, enforces the 256 KiB raw-body limit, accepts an `Idempotency-Key`, and transactionally fans out `PENDING` deliveries to the tenant's endpoints. Replays with the same key and body return `202` with `Idempotent-Replayed: true`; a different body returns `409`.
- **Durable delivery:** The worker's outbox dispatcher polls PostgreSQL about every second for due deliveries and enqueues them with deterministic job IDs. A leader-locked sweeper repairs lost jobs.
- **Signed, SSRF-safe requests:** The worker sends HMAC-SHA256 signed requests (`X-Webhook-Id`, `X-Webhook-Timestamp`, `X-Webhook-Signature`), validates the destination at creation and send time with pinned DNS/IP checks, enforces timeouts, and does not follow redirects.
- **Retries and dead letters:** Full-jitter exponential backoff is scheduled in PostgreSQL/BullMQ. Exhausted deliveries are dead-lettered, logged with each attempt, and can be replayed individually or in a batch (only for `ACTIVE` endpoints). Replay resets `enqueuedAt = null` and starts a new run.
- **Observability UI:** A dark, responsive dashboard overview with real 24-hour totals, success rate over completed deliveries, P95 attempt latency, attempt-volume charts (24h/7d/30d), an outcome chart, endpoint health, queue state, recent failures, and a filterable recent-activity table. Deliveries, attempts, dead letters, endpoints, and API keys each have dedicated pages with loading, empty, and error states.
- **Read-only demo:** `/demo` works without an account or session. It shows seeded demo data, disables mutations and replays, exposes no dashboard-only actions, and anchors its time windows to the newest demo delivery so old seed data never looks empty.
- **Optional S3 storage:** When `AWS_REGION` and `S3_BUCKET` are configured, request bodies strictly larger than 32 KiB and dead-letter archives are stored in a private S3-compatible bucket. Presigned GET URLs require tenant ownership and expire quickly. A worker cleanup job removes unreferenced old objects. Without storage configuration, payloads stay inline in PostgreSQL up to 256 KiB.
- **Demo receiver:** A PostgreSQL-backed public receiver endpoint captures and verifies demo deliveries; its mode is session-protected.
- **Health and hardening:** Web `GET /api/health` checks PostgreSQL only. The worker exposes `GET /healthz` for PostgreSQL and Redis. Security headers, non-root production Dockerfiles, and graceful worker shutdown are included.

### Not implemented

- Per-customer Redis rate limiting.
- Automatic transition to `AUTO_DISABLED` after repeated failures. The endpoint status and display exist in the schema/seed, but the automatic transition is not implemented.
- k6 load-test scripts and an OpenAPI specification.

## Architecture

```text
Client ──HTTPS──> Next.js web app (OAuth, dashboard, API keys, endpoints, ingestion)
                         │
                         │ writes Event + Delivery rows (enqueuedAt = null)
                         │ PostgreSQL only; no Redis client
                         ▼
                  PostgreSQL 18
                         │
                         │ outbox dispatcher (~1s) + sweeper + delivery state
                         ▼
            Separate BullMQ worker ──HTTPS──> Customer webhook endpoint
                         │
                         ├── Redis 8 (BullMQ jobs, leader locks)
                         └── optional private S3 bucket (large payloads, DLQ archives)
```

**Time-window contract for the overview:** a delivery belongs to a window by `Delivery.createdAt` using the half-open interval `[windowStart, windowEnd)`. Totals, outcomes, endpoint health, and activity context all use this timestamp. Attempt volume and P95 latency use `DeliveryAttempt.startedAt` with the same interval. `/demo` sets the effective window end to the newest demo delivery's `createdAt` plus 1 ms so that newest record is included in the half-open window.

### Key implementation rules

- The web app has no Redis client, no `REDIS_URL` in its environment schema, and no worker bridge.
- The worker dispatcher only enqueues `PENDING` deliveries with `enqueuedAt = null`, an `ACTIVE` endpoint, and a non-demo owner.
- Job IDs are `delivery-<deliveryId>-run-<runNumber>` and never contain `:`.
- `Delivery.attemptCount` in PostgreSQL is authoritative for the retry budget (default 8 total attempts). Retry delay is `random(0, min(cap, base * 2^(n-1)))`.
- S3 is an all-or-nothing optional feature gate. Inline delivery continues to work when storage is not configured.
- The `/demo` shell and overview render no sign-out control, no "Add Endpoint" action, and no links to protected `/dashboard` pages.

## Tech stack

- Next.js `16.5.3` (App Router), React `19.3.1`, Tailwind CSS `4.3.5`, TypeScript `6.0.3`
- Prisma / `@prisma/client` / `@prisma/adapter-pg` `7.10.1`, PostgreSQL `18`
- BullMQ `6.9.3`, ioredis `6.2.0`, Redis `8.10.5`
- Better Auth `1.7.32`, Zod `4.6.7`, AWS SDK v3
- Jest `30.5.2`, React Testing Library `16.3.3`

## Local setup

Prerequisites: Node.js 24, npm 11, and Docker Desktop with Compose v2 (for local PostgreSQL, Redis, and Garage S3).

Run from `webhook-delivery/`:

```bash
# 1. Install dependencies (postinstall generates Prisma Client)
npm ci

# 2. Create the local environment file, then adjust values as needed
# PowerShell: Copy-Item .env.example .env
cp .env.example .env

# 3. Start PostgreSQL 18, Redis 8.10.5, and Garage S3
npm run infra:up

# 4. Apply committed migrations and seed the read-only demo tenant
npm run db:deploy
npm run db:seed

# 5. Start the web app
npm run dev
```

Open `http://localhost:3000`. To exercise real deliveries locally, run the worker in a second terminal with the same `.env`:

```bash
npm run worker:dev
```

The worker starts the outbox dispatcher, BullMQ delivery worker, sweeper, and health server on `WORKER_HEALTH_PORT` (default `3001`, `GET /healthz`). For a local webhook target, set `ALLOW_LOCALHOST_WEBHOOKS=true` with `NODE_ENV=development`; production rejects that flag.

### Environment notes

- Copy `.env.example`; it contains every supported variable. Replace the example `ENCRYPTION_KEY` and `BETTER_AUTH_SECRET` for any shared or production environment.
- Add a GitHub and/or Google OAuth client pair to test real sign-in. Without provider credentials, `/sign-in` explains that no provider is configured.
- `REDIS_URL` is required by the worker and is intentionally absent from the web environment schema.
- Optional S3 settings: `AWS_REGION`, `S3_BUCKET`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE`, credentials or an IAM role, `S3_PRESIGN_EXPIRES_SECONDS`, and `STORAGE_RETRY_DELAY_MS`. Both `AWS_REGION` and `S3_BUCKET` must be set to enable S3, or both omitted for inline-only mode.
- `DELIVERY_MAX_ATTEMPTS` controls the retry budget shown in the dashboard and used by the worker.

### Routes

- Public: `/`, `/sign-in`, `/demo`, `/api/health`
- Session-protected UI: `/dashboard`, `/dashboard/endpoints`, `/dashboard/deliveries`, `/dashboard/dead-letters`, `/dashboard/api-keys`
- Public demo receiver: `POST /api/demo/receiver/[endpointId]`
- Session-protected demo receiver toggle: `PATCH /api/demo/receiver/[endpointId]`

## API reference

Session-authenticated management routes use cookies; ingestion uses an API key. Errors use `{ "error": { "code": "...", "message": "..." } }`.

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `POST /api/events` | `Authorization: Bearer whk_...` | Ingest `{ "type": "...", "payload": { ... } }` with `Idempotency-Key`. Returns `202` with `{ event }` and fans out deliveries. |
| `GET /api/events/[id]/payload` | Session | Returns a short-lived presigned payload URL after tenant ownership is checked. |
| `GET /api/api-keys` | Session | List safe API-key fields. |
| `POST /api/api-keys` | Session | Create a key; returns the `whk_` secret once. |
| `POST /api/api-keys/[id]/revoke` | Session | Revoke a key immediately. |
| `GET /api/endpoints` | Session | List the tenant's endpoints. |
| `POST /api/endpoints` | Session | Create an endpoint and its first `whsec_` signing secret. |
| `GET /api/endpoints/[id]` | Session | Read one endpoint. |
| `PATCH /api/endpoints/[id]` | Session | Update name, URL, and/or event-type subscriptions. |
| `POST /api/endpoints/[id]/disable` | Session | Pause an endpoint; pending deliveries remain. |
| `POST /api/endpoints/[id]/enable` | Session | Re-enable and reset pending deliveries to `enqueuedAt = null`. |
| `POST /api/endpoints/[id]/secrets/rotate` | Session | Create a new signing secret with overlap. |
| `GET /api/metrics` | Session | Tenant queue depth, paused count, success rate, P95 latency, and open dead-letter count. |
| `GET /api/deliveries` | Session | Filterable, paginated delivery history. |
| `GET /api/deliveries/[id]` | Session | Delivery detail. |
| `GET /api/deliveries/[id]/attempts` | Session | Paginated attempts for a delivery. |
| `GET /api/dead-letters` | Session | List dead letters. |
| `POST /api/dead-letters/[id]/replay` | Session | Replay one dead letter for an active endpoint. |
| `POST /api/dead-letters/replay-all` | Session | Replay all eligible open dead letters. |
| `GET /api/dead-letters/[id]/archive` | Session | Presigned archive URL after tenant ownership is checked. |
| `POST /api/demo/receiver/[endpointId]` | Public | Demo receiver for signed deliveries. |
| `PATCH /api/demo/receiver/[endpointId]` | Session | Change demo receiver mode. |
| `GET /api/health` | Public | PostgreSQL connectivity health check. |

### Ingest an event

```bash
curl -X POST http://localhost:3000/api/events \
  -H "Authorization: Bearer whk_your_key" \
  -H "Idempotency-Key: order-123-created" \
  -H "Content-Type: application/json" \
  -d '{"type":"order.created","payload":{"id":"ord_123","total":4900}}'
```

`type` is 1–100 characters starting with a letter or digit, followed by letters, digits, `.`, `_`, or `-`. `payload` must be a JSON object. The raw body is stored byte-for-byte for signing. Requests over 256 KiB return `413`; invalid JSON returns `400`; schema failures return `422`.

Delivery signatures use:

```text
X-Webhook-Id: <event id>
X-Webhook-Timestamp: <unix seconds>
X-Webhook-Signature: v1=<hex HMAC-SHA256(secret, eventId + "." + timestamp + "." + rawBodyBytes)>
```

Multiple `v1=` signatures are sent during secret rotation overlap.

## Testing

Measured on the current branch:

```text
npm run test:unit    17 suites, 123 tests passed
npm test             33 suites, 197 tests passed (123 unit + 74 integration)
```

Integration tests require local PostgreSQL, Redis, and Garage S3 from `npm run infra:up` and a valid `.env`. They exercise real Prisma/PostgreSQL, real BullMQ/Redis, and local Garage storage. New overview tests cover anchored old-dated windows, tenant scoping, half-open boundaries, Delivery/Attempt timestamp consistency, summary/outcome/health agreement, chart/format helpers, demo shell restrictions, and overview rendering with populated and empty states.

Common commands:

| Command | What it does |
| --- | --- |
| `npm run dev` | Start Next.js development server. |
| `npm run build` | Generate Prisma Client and build Next.js for production. |
| `npm run lint` | ESLint. |
| `npm run typecheck` | Generate Next route types and run `tsc --noEmit`. |
| `npm run test:unit` | Unit and React Testing Library tests. |
| `npm run test:integration` | PostgreSQL/Redis/Garage integration tests. |
| `npm test` | Run every Jest suite serially. |
| `npm run db:deploy` | Apply committed migrations. |
| `npm run db:seed` | Run the idempotent demo seed. |
| `npm run infra:up` / `down` / `logs` | Local Docker Compose helpers. |
| `npm run worker:dev` / `worker:start` | Run the worker with or without watch mode. |

## Operations and deployment

- `docs/production-deployment.md` covers managed Vercel + Railway deployment, OAuth callbacks, environment variables, health checks, and rollback.
- `docs/deployment-connectivity.md` covers the PostgreSQL-only web boundary, worker networking, and outbox flow.
- `.github/workflows/ci.yml` runs migrations, seed, schema validation, lint, typecheck, all tests, production build, and Docker checks.
- `.github/workflows/deploy.yml` runs migrations, deploys the Railway worker first, then deploys Vercel web.
- When enabling S3, configure and verify the worker first, then enable the same settings on the web app.

Health checks:

- Web: `GET /api/health` — PostgreSQL `SELECT 1` only.
- Worker: `GET :$WORKER_HEALTH_PORT/healthz` — PostgreSQL `SELECT 1` and Redis `PING`.
