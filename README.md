# Webhook Delivery Service

A production-style, multi-tenant webhook delivery service built phase by phase. Customers authenticate with OAuth, manage endpoints and API keys, and ingest events that are fanned out, signed, retried with jitter, dead-lettered, and replayed.

> **Current status (after Phase 6):** Phases 1–6 are implemented and tested. This includes OAuth with verified-email account linking, API keys, endpoints with encrypted signing secrets and rotation overlap, `POST /api/events` ingestion with API-key auth, Zod validation, a 256 KiB raw-body limit and tenant-scoped idempotency, a PostgreSQL-first outbox, a separate BullMQ worker with HMAC-SHA256 signing, send-time SSRF protection, timeouts and no redirects, retries and dead-lettering, observability APIs, dashboard viewers, replay one/all, a Postgres-backed read-only demo receiver, and production Docker/CI/CD hardening. **Vercel is PostgreSQL-only:** the web app has no Redis env setting or Redis client.
>
> **Still deferred:** payloads are currently stored inline in PostgreSQL (S3 offload above 32 KiB and dead-letter archives are Phase 7), per-customer Redis rate limiting and automatic 5-failure auto-disable transitions are Phase 8, and k6 load tests / OpenAPI docs are Phase 9. Production deployment is documented in [`docs/production-deployment.md`](docs/production-deployment.md).

## Repository layout

```text
webhook-delivery/
├── .github/workflows/
│   ├── ci.yml                        # CI: migrate, seed, lint, typecheck, tests, build, Docker checks
│   └── deploy.yml                    # main-only CD: migrate, deploy Vercel web, deploy Railway worker
├── docs/
│   ├── deployment-connectivity.md    # Secure Vercel + Railway connectivity and outbox design
│   └── production-deployment.md      # Pricing, env vars, OAuth callbacks, dashboard setup, rollback
├── prisma/
│   ├── migrations/                   # 4 committed migrations (init through event subscriptions)
│   ├── schema.prisma
│   └── seed.ts
├── src/
│   ├── app/
│   │   ├── api/auth/[...all]/route.ts        # Better Auth handler
│   │   ├── api/api-keys/…                    # list/create, revoke
│   │   ├── api/endpoints/…                   # CRUD, disable, enable, rotate secret
│   │   ├── api/events/route.ts               # API-key event ingestion
│   │   ├── api/health/route.ts               # PostgreSQL-only web health check
│   │   ├── api/metrics/route.ts              # tenant metrics
│   │   ├── api/deliveries/…                  # list/detail/attempts
│   │   ├── api/dead-letters/…                # list/replay one/replay all
│   │   ├── api/demo/receiver/[endpointId]/…  # public demo receiver + mode toggle
│   │   ├── dashboard/…                       # overview, endpoints, API keys, deliveries, dead letters
│   │   ├── demo/page.tsx                     # public read-only demo view
│   │   ├── sign-in/page.tsx                  # OAuth sign-in
│   │   └── page.tsx                          # public landing page
│   ├── components/                           # dashboard client managers and auth UI
│   ├── generated/prisma/                     # generated client (gitignored)
│   ├── lib/
│   │   ├── api/body.ts                       # streaming byte-limited request reader
│   │   ├── api/route.ts                      # session auth wrapper, Origin check, JSON errors
│   │   ├── crypto/secrets.ts                 # whk_ keys, whsec_ AES-256-GCM envelope
│   │   ├── delivery/                         # job IDs, full-jitter backoff, HMAC signatures
│   │   ├── endpoints/                        # Zod schemas + endpoint service
│   │   ├── events/                           # ingestion Zod schemas + transactional service
│   │   ├── dead-letters/service.ts           # transactional single/batched replay
│   │   ├── observability/service.ts          # metrics, filters, pagination, attempts
│   │   ├── demo/                             # Postgres-backed demo receiver core
│   │   ├── security/webhook-url.ts           # creation-time URL/SSRF validation
│   │   ├── api-keys.ts, auth.ts, auth-client.ts, auth-session.ts
│   │   ├── env.ts                            # web schema + worker-only parseWorkerEnv()
│   │   ├── db.ts, prisma-client.ts           # lazy Prisma 7 + pg adapter
│   │   └── demo-seed.ts                      # read-only demo tenant fixture
│   └── worker/                               # WORKER ONLY — never imported by src/app
│       ├── index.ts                          # worker entry point + graceful shutdown
│       ├── dispatcher.ts                     # ~1s PostgreSQL outbox dispatcher
│       ├── processor.ts                      # signed HTTP delivery, retry, DLQ state
│       ├── ssrf-fetch.ts                     # pinned DNS/IP fetch, timeout, no redirects
│       ├── sweeper.ts / job-helper.ts        # lost-job recovery + shared ensureDeliveryJob
│       ├── leader-lock.ts                    # Redis leader lock for sweeper
│       ├── health.ts                         # /healthz + /health probe server
│       ├── shutdown.ts                       # idempotent SIGTERM/SIGINT draining
│       ├── queue.ts / redis.ts               # BullMQ queue + ioredis helpers
├── tests/
│   ├── helpers/integration.ts
│   ├── integration/                          # real PostgreSQL + Redis tests (incl. E2E lifecycle)
│   └── unit/                                 # pure helpers, worker health/shutdown, RTL homepage
├── Dockerfile / Dockerfile.worker            # non-root production images with HEALTHCHECK
├── docker-compose.yml                        # local PostgreSQL 18 + Redis 8.10.5
├── docker-compose.prod.yml                   # self-hosted production-like stack
├── .env.production.example                   # placeholder-only production template
├── jest.config.js
├── package.json
├── prisma7.config.ts
└── tsconfig.json
```

## Architecture (target system)

```text
Client ──HTTPS──▶ Next.js on Vercel (OAuth, dashboard, API keys, endpoints, event ingestion)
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
                  Large payloads / DLQ archives ──▶ Private S3 bucket (Phase 7)
```

- **PostgreSQL is the source of truth.** Events and deliveries are durable before Redis sees anything.
- **Vercel never touches Redis.** It writes PostgreSQL only. `REDIS_URL` is not part of the web environment schema, and `src/worker/` is not imported by any web route.
- **The worker owns Redis.** The outbox dispatcher polls due `PENDING` deliveries with `enqueuedAt IS NULL` about every second and enqueues them using deterministic job IDs. The sweeper repairs lost jobs. The worker also performs HTTP deliveries, retries, and dead-lettering; per-customer rate limiting and automatic auto-disable transitions are scheduled for Phase 8.
- **S3** will store large payloads and dead-letter archives in Phase 7; until then all ingestion payloads are stored inline in `Event.payload` (up to the 256 KiB request limit) and `payloadS3Key` stays `NULL`.

## Approved decisions

| Area | Decision |
| --- | --- |
| Web → persistence | Vercel writes **PostgreSQL only**. No Vercel Redis, no health check that pings Redis, no demo-receiver Redis deduplication (use PostgreSQL uniqueness/state), and no HTTPS enqueue bridge. |
| Worker outbox | Worker dispatcher (`src/worker/dispatcher.ts`) runs about every **1s** and enqueues due `PENDING` deliveries with `enqueuedAt = null` whose endpoint is `ACTIVE` and owner is non-demo. Ingest, replay, and re-enable leave `enqueuedAt = null`. Implemented. |
| Sweeper | Kept for lost jobs. Runs every 30s under a Redis leader lock, default 60s grace, keyset scan by `(nextAttemptAt, id)` in batches of 100. Only `PENDING`, non-demo, `ACTIVE`-endpoint rows qualify. Missing job → add same deterministic ID; `completed`/`failed` retained job → remove then re-add; waiting/delayed/active/waiting-children → skip. |
| Job IDs | `buildDeliveryJobId(deliveryId, runNumber)` returns `delivery-<deliveryId>-run-<runNumber>`; never contains `:` (BullMQ Redis key separator). |
| Retry budget | 8 total attempts. BullMQ `attempts: 1`; PostgreSQL `Delivery.attemptCount` is authoritative. |
| Backoff | Full jitter: `random(0, min(cap, base × 2^(n-1)))` after failed attempt `n`. Defaults `base=30000ms`, `cap=3600000ms`. Ceilings after failures 1–7: `30s, 60s, 120s, 240s, 480s, 960s, 1920s`. |
| Retry scheduling | Worker persists `nextAttemptAt` and uses BullMQ `moveToDelayed` + `DelayedError`; BullMQ `attempts` stays 1. |
| Endpoint states | `ACTIVE`, `DISABLED`, `AUTO_DISABLED` only (no `autoDisabled` boolean). Disabling never cancels deliveries; disabled-endpoint rows are paused (`PENDING (paused)`). |
| Auto-disable / re-enable | Re-enable is implemented as a transaction resetting `status`, failures, disabled metadata, and leaves pending deliveries at `enqueuedAt = null` so the worker outbox resumes them. Automatic transition after 5 consecutive dead-lettered deliveries (with a reason) is **not implemented yet** (Phase 8); the demo seed contains an illustrative `AUTO_DISABLED` endpoint. Replay is only for `ACTIVE` endpoints. |
| Delivery contract | `X-Webhook-Id = Event.id`; fresh `X-Webhook-Timestamp` Unix seconds and `X-Webhook-Signature = v1=hex(HMAC-SHA256(secret, messageId + "." + timestamp + "." + rawBodyBytes))` per attempt; multiple `v1=` signatures during overlap; timestamp ±300s checked before HMAC. |
| API keys | `whk_` + 32 random bytes (base64url). Shown once; stored as SHA-256 hex (`keyHash`, unique) + 12-char display prefix. Revocation is immediate. |
| Signing secrets | `whsec_` + 32 random bytes (base64url). Stored AES-256-GCM with random 96-bit IV and 128-bit tag in a versioned envelope. Rotation overlap defaults to 24h (`SIGNING_SECRET_OVERLAP_HOURS`), configurable including `0`. |
| Idempotency | `POST /api/events` returns `202`; duplicate matching `(userId, Idempotency-Key)` and raw-body SHA-256 returns `202` + `Idempotent-Replayed: true`; differing hash returns `409`; keys are tenant-scoped, so another tenant's key/event is never visible (cross-tenant ID lookups return `404`); max raw body 256 KiB; payloads are stored inline today; S3 offload above 32 KiB is Phase 7. |
| Event ingestion | `POST /api/events` uses `Authorization: Bearer whk_...` and `Idempotency-Key`; JSON body `{ "type": "...", "payload": { ... } }`; raw body is stored byte-for-byte in `Event.payload`; one transaction inserts the Event and fans out `PENDING` Deliveries (`enqueuedAt = null`) to every endpoint for the tenant, including disabled/auto-disabled endpoints (their rows stay paused). No Redis/worker call. |
| SSRF / delivery safety | Creation-time rejects non-HTTPS, credentials, fragments, private/loopback/link-local/CGNAT/metadata/multicast/reserved/IPv4-mapped IPv6, and private hostnames. Send-time DNS resolution and pinned lookup happen in the worker. Loopback allowed only when `NODE_ENV !== "production"` and `ALLOW_LOCALHOST_WEBHOOKS=true`. No proxies or redirects; default 5s timeout implemented. |
| Rate limits | **Planned for Phase 8, not implemented yet:** per-customer Redis token bucket (burst 10, refill 5 tokens/s) should delay scheduling but never drop events; it belongs worker-side because Vercel has no Redis access. |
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
- **Account linking policy:** `createAuth` configures `account.accountLinking` with `enabled: true`, `trustedProviders: []`, `requireLocalEmailVerified: true`, `allowDifferentEmails: false`, and `allowUnlinkingAll: false`. GitHub and Google are deliberately **not** trusted providers because trusted providers can implicitly link even when the provider's `email_verified` claim is false. With both the OAuth email and existing local user verified, implicit linking succeeds; if either one is unverified, linking is refused (`account not linked`) and no session/account is created. Integration tests cover the verified link, provider-unverified rejection, and local-unverified rejection.
- **Session mutation Origin verification:** Better Auth's built-in `originCheckMiddleware` validates `Origin` on non-GET auth endpoints (including `/sign-out` and other session mutations) against `trustedOrigins: [env.APP_URL]`. `advanced.disableOriginCheck: false` keeps this enabled under `NODE_ENV=test` (Better Auth otherwise defaults it off in tests), so the integration test exercises production behavior: a foreign Origin gets `403`. Session-authenticated management API mutations also call `assertTrustedOrigin()` in `withApiAuth`, comparing the `Origin` header with the origin of `APP_URL` and returning `403 invalid_origin` on mismatch; the same test verifies both the auth endpoint and `POST /api/api-keys`.
- Sign out is handled by the dashboard header client button.

### API keys

- Dashboard page `/dashboard/api-keys` and API routes:
  - `GET /api/api-keys` — list safe fields (id, name, prefix, lastUsedAt, revokedAt, createdAt).
  - `POST /api/api-keys` — `{ "name": "Production" }` → `201 { apiKey, secret }`; secret is shown once.
  - `POST /api/api-keys/:id/revoke` — sets `revokedAt`; repeat revoke returns `409`; cross-tenant IDs return `404`.
- `authenticateApiKey()` (used by Phase 3 ingestion) accepts `Authorization: Bearer whk_...`, rejects revoked/demo/unknown keys with `null`, and updates `lastUsedAt`.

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
- `enqueuedAt = null` means "not yet handed to BullMQ by the worker dispatcher". Ingest, replay, and re-enable always write/leave null. The worker dispatcher (`src/worker/dispatcher.ts`) marks `enqueuedAt` only after BullMQ accepts the deterministic job ID.

## Phase 3 features

### `POST /api/events` ingestion API

- **Authentication:** `Authorization: Bearer whk_...`; missing, malformed, unknown, revoked, and demo-user keys return `401 { "error": { "code": "unauthorized", ... } }`. `ApiKey.lastUsedAt` is updated on success.
- **Required header:** `Idempotency-Key` — trimmed, 1–255 characters, no control characters. Missing/invalid returns `422 validation_error`.
- **Body:** JSON object validated with Zod and strict keys:
  ```json
  {
    "type": "order.created",
    "payload": { "id": "ord_123", "total": 4900 }
  }
  ```
  `type` is trimmed, 1–100 chars, starts with letter/digit, then letters/digits/`.`/`_`/`-`. `payload` must be a JSON object. Extra top-level keys, missing `type`, arrays/primitives for `payload`, and invalid JSON are rejected (`400 invalid_json` for unreadable/non-JSON bodies, `422 validation_error` for schema failures).
- **Size limit:** 256 KiB (262,144 bytes) of raw request body. `Content-Length` is checked first and the stream is counted incrementally; over-limit returns `413 { "error": { "code": "payload_too_large", "message": "Request body exceeds the 256 KiB limit." } }`. An exact 262,144-byte body is accepted.
- **Success response:** `202 Accepted` (not 201) with:
  ```json
  {
    "event": {
      "id": "uuid",
      "type": "order.created",
      "idempotencyKey": "client-key",
      "payloadSize": 71,
      "deliveryCount": 3,
      "createdAt": "2027-..."
    }
  }
  ```
  `deliveryCount` includes paused deliveries for disabled/auto-disabled endpoints. A tenant with no endpoints gets `202` with `deliveryCount: 0`.
- **Idempotency and concurrency:** uniqueness is `Event(userId, idempotencyKey)`. `requestHash` is SHA-256 of the **raw request bytes**, and the raw body is stored byte-for-byte in `Event.payload` for later signing. There is no pre-insert lookup: every request attempts the same transaction, and PostgreSQL's unique index arbitrates concurrent races. The losing transaction rolls back with `P2002`, then:
  - same key + same hash → `202` with header `Idempotent-Replayed: true`, returning the existing event id with no new deliveries;
  - same key + different hash → `409 conflict` (`Idempotency-Key was already used with a different request body.`).
  - Keys are tenant-scoped: another tenant can reuse the same key/body independently and never sees this tenant's event. Future cross-tenant resource-ID lookups return `404`.
- **Transactional fan-out:** one transaction inserts `Event` and `Delivery` rows for **all** endpoints belonging to that tenant, including `DISABLED` and `AUTO_DISABLED` endpoints. Every delivery is `PENDING`, `runNumber = 1`, `attemptCount = 0`, `replayCount = 0`, `nextAttemptAt = now`, and `enqueuedAt = null`. Disabled endpoints' rows remain paused; the worker dispatcher only picks `ACTIVE` endpoints. There is no Redis, BullMQ, or worker call on the web side.
- **Inline payloads (Phase 3):** `Event.payload` holds the raw bytes, `payloadS3Key = null`, and `payloadSize = raw byte length`. S3 offload above 32 KiB is intentionally deferred to Phase 7.
- **No schema migration needed:** Phase 3 uses the existing `Event_payload_source_check`, `Event_payload_size_check`, and unique index `(userId, idempotencyKey)`.

### Try ingestion with PowerShell

Prerequisites: PostgreSQL is running, migrations/seeds are applied, `npm run dev` is running, and you have signed in to create at least one endpoint and one API key in the dashboard (copy the `whk_...` key when shown). These commands work in Windows PowerShell 5.1:

```powershell
function Send-WebhookEvent {
  param(
    [string]$BaseUrl = "http://localhost:3000",
    [Parameter(Mandatory = $true)][string]$ApiKey,
    [Parameter(Mandatory = $true)][string]$IdempotencyKey,
    [Parameter(Mandatory = $true)][string]$JsonBody
  )

  $headers = @{
    Authorization     = "Bearer $ApiKey"
    "Idempotency-Key" = $IdempotencyKey
  }

  try {
    $response = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "$BaseUrl/api/events" `
      -Headers $headers -ContentType "application/json; charset=utf-8" `
      -Body ([System.Text.Encoding]::UTF8.GetBytes($JsonBody))
    return [pscustomobject]@{
      StatusCode = [int]$response.StatusCode
      Replayed   = $response.Headers["Idempotent-Replayed"]
      Body       = $response.Content
    }
  } catch {
    $webResponse = $_.Exception.HttpResponseMessage
    if ($null -eq $webResponse) { $webResponse = $_.Exception.Response }
    if ($null -eq $webResponse) { throw }

    $errorBody = $_.ErrorDetails.Message
    if (-not $errorBody -and ($webResponse -is [System.Net.HttpWebResponse])) {
      $reader = New-Object System.IO.StreamReader($webResponse.GetResponseStream())
      try { $errorBody = $reader.ReadToEnd() } finally { $reader.Dispose() }
    } elseif (-not $errorBody -and $webResponse.Content) {
      $errorBody = $webResponse.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    }

    return [pscustomobject]@{
      StatusCode = [int]$webResponse.StatusCode
      Replayed   = $null
      Body       = $errorBody
    }
  }
}

$baseUrl = "http://localhost:3000"
$apiKey  = "whk_PASTE_YOUR_KEY_HERE"

# 1) First request -> 202, no Idempotent-Replayed header.
$key  = [guid]::NewGuid().ToString()
$body = @{ type = "order.created"; payload = @{ id = "ord_123"; total = 4900 } } |
  ConvertTo-Json -Depth 10 -Compress
Send-WebhookEvent -BaseUrl $baseUrl -ApiKey $apiKey -IdempotencyKey $key -JsonBody $body

# 2) Exact retry -> 202 with Replayed = true and the same event id.
Send-WebhookEvent -BaseUrl $baseUrl -ApiKey $apiKey -IdempotencyKey $key -JsonBody $body

# 3) Same key with a different body -> 409 conflict.
$differentBody = @{ type = "order.created"; payload = @{ id = "ord_999"; total = 100 } } |
  ConvertTo-Json -Depth 10 -Compress
Send-WebhookEvent -BaseUrl $baseUrl -ApiKey $apiKey -IdempotencyKey $key -JsonBody $differentBody

# 4) Invalid schema -> 422 validation_error.
Send-WebhookEvent -BaseUrl $baseUrl -ApiKey $apiKey -IdempotencyKey ([guid]::NewGuid().ToString()) `
  -JsonBody '{"type":"order.created","payload":[1,2,3]}'

# 5) Oversized body (> 256 KiB) -> 413 payload_too_large.
$bigBody = @{ type = "order.created"; payload = @{ blob = ("x" * 270000) } } |
  ConvertTo-Json -Depth 5 -Compress
Send-WebhookEvent -BaseUrl $baseUrl -ApiKey $apiKey -IdempotencyKey ([guid]::NewGuid().ToString()) -JsonBody $bigBody
```

Inspect the persisted event and fan-out rows:

```powershell
docker compose exec -T postgres psql -U webhook -d webhook_delivery -c 'SELECT e."id", e."type", e."idempotencyKey", e."payloadSize", count(d."id") AS deliveries FROM "Event" e LEFT JOIN "Delivery" d ON d."eventId" = e."id" GROUP BY e."id" ORDER BY e."createdAt" DESC LIMIT 5;'
docker compose exec -T postgres psql -U webhook -d webhook_delivery -c 'SELECT d."status", d."enqueuedAt", e."status" AS endpoint_status FROM "Delivery" d JOIN "Endpoint" e ON e."id" = d."endpointId" ORDER BY d."createdAt" DESC LIMIT 10;'
```

Expect `enqueuedAt` to be empty/NULL immediately after ingest, `status = PENDING`, and paused rows for disabled endpoints. Once the worker is running, its outbox dispatcher marks `enqueuedAt` after adding the BullMQ job; paused rows remain at `enqueuedAt = null`.

### Try lint, typecheck, tests, and build with PowerShell

Run each command separately (each is its own PowerShell invocation; there is no `&&`):

```powershell
npm run lint
npm run typecheck
npm test
npm run build
```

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

Both services should show `healthy`. Redis starts with a password, AOF persistence (`appendfsync everysec`), and `maxmemory-policy noeviction`. Redis is used only by integration tests and the separate worker; the web app never connects to it.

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

Four migrations are applied: the initial schema, the Phase 2 outbox/auth/endpoints migration, the Phase 4 demo-receiver receipts migration, and the Phase 3 endpoint event-type subscriptions migration. Seed summary:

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

Open [http://localhost:3000](http://localhost:3000). `/` is the landing page; `/sign-in` starts OAuth; `/demo` is the public read-only demo; `/dashboard`, `/dashboard/endpoints`, `/dashboard/api-keys`, `/dashboard/deliveries`, and `/dashboard/dead-letters` require a session.

### 6. Run the worker

In a second PowerShell terminal (same local `.env` with PostgreSQL and Redis running):

```powershell
npm run worker:dev
```

The worker runs the outbox dispatcher, BullMQ delivery worker, sweeper, and health probe on `WORKER_HEALTH_PORT` (default `3001`, `GET /healthz`). Use `npm run worker:start` without watch mode. For a local webhook target when developing, set `ALLOW_LOCALHOST_WEBHOOKS=true` and `NODE_ENV=development`; production validation rejects that flag. Self-hosted production Compose and managed Vercel + Railway deployment steps are in [`docs/production-deployment.md`](docs/production-deployment.md).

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
| `BETTER_AUTH_SECRET` | — (required) | yes | yes | Min 32 chars; use the same value on web and worker (worker env validation requires it). Signs Better Auth sessions on web. |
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
| `WORKER_CONCURRENCY` | `10` | ignored | yes | Delivery concurrency. |
| `WORKER_HEALTH_PORT` | `3001` | ignored | yes | Worker health port when `PORT` is not set. |
| `PORT` | unset | ignored | optional | Railway injects `PORT`; worker health probe binds to it when present. |
| `AWS_REGION`, `S3_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | unset | accepted, unused | accepted, unused | Reserved for Phase 7 S3 payload/archive storage; not used yet, so payloads stay inline in PostgreSQL. |

## API response conventions

- Success responses return JSON objects such as `{ apiKeys }`, `{ apiKey, secret }`, `{ endpoints }`, `{ endpoint }`, `{ endpoint, signingSecret, secretId, overlapUntil }`, or `{ event }` (ingestion, `202`; replay adds `Idempotent-Replayed: true`).
- Errors always use `{ "error": { "code": "...", "message": "..." } }`.
- `400` invalid JSON, `401` unauthenticated/invalid API key, `403` demo read-only or invalid Origin, `404` missing or cross-tenant resource, `409` conflict (revoked API key or idempotency body mismatch), `413` oversized body (management 16 KiB, event ingestion 256 KiB), `422` validation error, `500` unexpected error with no internals leaked.
- Management JSON bodies are limited to 16 KiB; event ingestion bodies are limited to 256 KiB raw bytes.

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

Phase 3 adds **no new migration**. `POST /api/events` uses the existing `Event` columns (`type`, `idempotencyKey`, `requestHash`, `payload`, `payloadS3Key`, `payloadSize`), the unique `(userId, idempotencyKey)` index, and the payload check constraints. `payload` is the raw request body; `payloadS3Key` stays `NULL` until Phase 7.

## Outbox, retry, and sweeper behavior

### Postgres-first outbox flow

1. Ingest transaction (`POST /api/events`, Phase 3) commits `Event` + `Delivery` rows with `enqueuedAt = null` and `nextAttemptAt = now()` in one transaction. Replay and re-enable also leave/reset `enqueuedAt = null`.
2. The **web app stops there**. It returns `202` without any Redis or worker call.
3. The worker's outbox dispatcher polls about once per second for due `PENDING` deliveries with `enqueuedAt IS NULL`, an `ACTIVE` endpoint, and a non-demo owner. It adds each with its deterministic job ID and marks `enqueuedAt` after a successful add. A failed add remains null and is retried on the next tick.
4. The worker's sweeper runs every `SWEEPER_INTERVAL_MS` under a Redis leader lock and scans overdue rows (`nextAttemptAt <= now - grace`). Missing jobs are added with the same deterministic ID; retained `completed`/`failed` jobs are removed and re-added; all other states are skipped.
5. Disabled endpoints and demo rows are skipped. Pausing keeps pending rows intact; re-enabling resets `enqueuedAt = null` so the dispatcher resumes them.

**Worker-phase shared helper requirement (recorded now):** when the outbox dispatcher is implemented, it and the sweeper MUST share one helper for the remove-then-add rule — look up the deterministic job ID; missing → add; retained `completed`/`failed` → remove then add; `waiting`/`delayed`/`active`/`waiting-children` → skip. The current implementation lives in `src/worker/sweeper.ts` (`ensureDeliveryJob` inside `sweepOverdueDeliveries`); extract it into a shared worker module when adding the dispatcher instead of duplicating the logic. This note is also recorded in `docs/deployment-connectivity.md` and the `src/worker/sweeper.ts` comment.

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
npm run test:unit        # 105 tests across 13 suites: job ID, backoff, env, crypto, signatures, SSRF fetch/URL, security headers, worker health/shutdown, Redis config, RTL homepage
npm run test:integration # 54 tests across 13 suites: sweeper, seed, API keys, endpoints, auth linking/Origin, event ingestion, origin guard, worker delivery, demo receiver, observability/replay, Phase 5 HTTP API, health, E2E lifecycle
npm test                 # 159 tests across 26 suites
```

Integration tests require PostgreSQL and Redis from Docker Compose and a valid `.env` (including the Phase 2 secrets). They use real Prisma/PostgreSQL, real Redis/BullMQ in the sweeper tests, and unique test users that are cleaned up after each test:

- `tests/integration/sweeper.test.ts` — enqueue-failure recovery, retained terminal job replacement, skip states, keyset pagination (real BullMQ worker).
- `tests/integration/seed.test.ts` — demo seed idempotency and counts.
- `tests/integration/api-keys.test.ts` — show-once secret, hash/prefix storage, authentication/`lastUsedAt`, revocation, validation, cross-tenant 404, demo read-only.
- `tests/integration/endpoints.test.ts` — encrypted current secret, tenant isolation, URL validation and loopback rules, update/disable/enable with outbox reset, rotation overlap 24h and 0h, demo read-only.
- `tests/integration/auth.test.ts` — Better Auth Prisma adapter init, anonymous session null, GitHub/Google OAuth redirect construction, Next route handler, API 401 guard; verified-email implicit account linking, provider-unverified and local-unverified rejection; foreign-Origin `403` on `/api/auth/sign-out` and management `POST` with allowed `APP_URL` origin succeeding.
- `tests/integration/events.test.ts` — `POST /api/events` API-key auth (missing/revoked/demo), Zod validation, 256 KiB boundary (`413` over limit, exact limit stored inline), `202` + replay/idempotency conflict, concurrent-request race (real PostgreSQL unique index), transactional fan-out to active/disabled/auto-disabled endpoints with `enqueuedAt = null`, tenant isolation, and zero-endpoint acceptance.
- `tests/integration/observability-replay.test.ts` — tenant metrics, filtered/paginated deliveries and attempts, single and batched replay, paused-endpoint skipping, tenant isolation, and demo read-only enforcement.
- `tests/integration/phase5-api.test.ts` — Phase 5 HTTP routes: tenant isolation, pagination/filtering, exact metrics, and `403 demo_read_only` on mutations.
- `tests/integration/demo-receiver.test.ts` — signature verification, stale timestamp rejection, SUCCESS deduplication, FAIL/TIMEOUT behavior without receipts, and tenant-scoped mode updates.
- `tests/integration/health.test.ts` — web `/api/health` PostgreSQL probe and `Cache-Control: no-store`.
- `tests/integration/e2e-lifecycle.test.ts` — full API-key ingest → outbox dispatch → real BullMQ worker → signed HTTP receiver flow covering success, 503 retry then success, dead-letter after exhausted attempts, replay creating run 2, redelivery success, and exact-body/HMAC verification on every request.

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
- All four migrations are applied or up to date; both seed runs print identical summaries.
- ESLint, TypeScript, and production build exit 0. Build route table includes `/`, `/sign-in`, `/dashboard` (overview, endpoints, API keys, deliveries, dead letters), `/demo`, `/api/auth/[...all]`, `/api/health`, `/api/api-keys` (+ revoke), `/api/endpoints` (+ id, disable, enable, secrets/rotate), `/api/events`, `/api/metrics`, `/api/deliveries` (+ id/attempts), `/api/dead-letters` (+ replay/replay-all), and `/api/demo/receiver/[endpointId]`.
- All 159 tests across 26 suites pass.
- `npm audit --omit=dev` reports `found 0 vulnerabilities`.
- Next.js web output does not import `ioredis`/`bullmq` or read `REDIS_URL`.
- Production images build, both health probes return 200, and the worker exits 0 after SIGTERM with `worker_shutting_down` then `worker_stopped` logs.

## Deployment connectivity

Production plan:

- **Vercel** — Next.js web app pinned to `iad1` (Washington, D.C.); PostgreSQL-only.
- **Railway Hobby** — PostgreSQL 18, Redis 8, and the separate worker in Railway US East, ideally one project/environment so private `.railway.internal` DNS works.
- **AWS S3** — private `us-east-1` bucket for large payloads and DLQ archives (Phase 7, not configured yet; payloads are currently inline in PostgreSQL).

Critical rules:

1. Vercel connects to Railway PostgreSQL over the **public TLS URL** (`sslmode=require`) with `DATABASE_POOL_MAX=3`.
2. Vercel has **no `REDIS_URL`, no Redis client, no worker bridge, no Redis health check, and no Redis demo dedupe**. Demo receiver dedupe uses PostgreSQL uniqueness/state.
3. Railway worker connects to PostgreSQL and Redis over private networking; `parseWorkerEnv()` requires `REDIS_URL`.
4. Vercel only writes Event/Delivery rows. The worker's about-1s outbox dispatcher enqueues due `enqueuedAt IS NULL` `PENDING` rows for `ACTIVE`, non-demo endpoints; the sweeper repairs lost jobs.

Full topology, TLS, credentials, connection budgets, Redis configuration, outbox design, and deployment checklist: [`docs/deployment-connectivity.md`](docs/deployment-connectivity.md). Managed production pricing, environment variables, OAuth callbacks, dashboard setup, health checks, and rollback: [`docs/production-deployment.md`](docs/production-deployment.md).

## Continuous integration and deployment

`.github/workflows/ci.yml` runs on push and pull request:

1. Checkout and Node `24.24.0` with npm cache
2. `npm ci`
3. Copy `.env.example` to `.env`
4. Start PostgreSQL 18 and Redis 8.10.5 via Docker Compose and wait for health
5. Assert Redis `maxmemory-policy=noeviction` and `appendonly=yes`
6. Apply migrations to the development database, seed the demo tenant, create/migrate `webhook_delivery_test`
7. Validate Prisma schema, lint, typecheck, run all tests, and build for production
8. Validate `docker-compose.prod.yml` with placeholder env values and build both production Docker images

`.github/workflows/deploy.yml` runs only after a successful `CI` workflow run for a push to `main` from this repository. It checks out the exact verified commit, runs `npm run db:deploy` with `PRODUCTION_DATABASE_URL`, deploys the Vercel web app, then deploys the Railway worker (`--service webhook-worker`). See [`docs/production-deployment.md`](docs/production-deployment.md).

## Phase boundary

Phases 1–6 are implemented. This covers Better Auth OAuth with verified-email account linking and Origin checks, session-protected dashboard, API key create/list/revoke, endpoint CRUD, URL safety validation, AES-256-GCM signing secrets with rotation overlap, PostgreSQL outbox, Redis-free web boundary, `POST /api/events` ingestion with API-key auth, Zod validation, 256 KiB limit, tenant-scoped idempotency including concurrent races, transactional fan-out, worker delivery with signing/SSRF protection/timeouts/no redirects/jittered retries/dead-lettering, observability APIs and dashboard views, replay one/all, read-only demo receiver, and production Docker/CI/CD hardening.

Not yet implemented: S3 payload offload above 32 KiB, dead-letter archives, presigned URLs and orphan cleanup (Phase 7); automatic 5-failure auto-disable transition and per-customer Redis rate limiting (Phase 8); k6 load tests / OpenAPI docs (Phase 9). Payloads are stored inline in PostgreSQL today.

## Phase 6: Production Dockerization & Hardening

- **Dockerfiles:**
  - `Dockerfile` — multi-stage Node 24 Alpine build for the Next.js standalone server, running as non-root `nextjs` (`UID 1001`) with `HEALTHCHECK` against `GET /api/health`.
  - `Dockerfile.worker` — production BullMQ worker image running as non-root `worker` (`UID 1001`) with `HEALTHCHECK` against `GET /healthz` on `WORKER_HEALTH_PORT` (`3001`).
  - `.dockerignore` — excludes `.env*`, `node_modules`, `.next`, `tests`, and build artifacts.
- **Production Compose (`docker-compose.prod.yml`):**
  - Internal bridge network with no host-exposed PostgreSQL or Redis ports.
  - Persistent volumes for PostgreSQL 18 and Redis 8.10.5 (`--appendonly yes`, `--maxmemory-policy noeviction`), healthchecks, `restart: unless-stopped`, `stop_grace_period: 30s` on the worker, and bounded `json-file` log rotation.
- **Security headers & correlation:** `next.config.ts` sets `output: "standalone"`, `poweredByHeader: false`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, `X-DNS-Prefetch-Control: off`, and `Permissions-Policy`. `apiErrorResponse` logs unexpected errors via `createLogger("api")` with `x-request-id` correlation.
- **Health endpoints:**
  - Web: `GET /api/health` (PostgreSQL `SELECT 1` only — never Redis).
  - Worker: `GET :3001/healthz` (PostgreSQL `SELECT 1` + Redis `PING`).
- **Build & validate locally (PowerShell):**
  ```powershell
  npx prisma validate --config prisma7.config.ts
  docker build -t webhook-delivery-web:local .
  docker build -f Dockerfile.worker -t webhook-delivery-worker:local .
  docker compose -f docker-compose.prod.yml config --quiet
  ```
- **Secret rotation:** Rotate `BETTER_AUTH_SECRET` to invalidate existing sessions. Rotate `ENCRYPTION_KEY` only via a planned re-encryption migration over `EndpointSecret.secretCiphertext`. Rotate webhook signing secrets via `POST /api/endpoints/:id/secrets/rotate` with configurable `SIGNING_SECRET_OVERLAP_HOURS`.

## Phase 4 & 5 features

- **Worker delivery pipeline (`src/worker/`):**
  - 1s PostgreSQL outbox dispatcher (`dispatchDueDeliveries`) and 30s Redis leader-locked sweeper (`acquireLeaderLock` + `sweepOverdueDeliveries`) sharing `ensureDeliveryJob`.
  - HMAC-SHA256 signing (`X-Webhook-Id`, `X-Webhook-Timestamp`, `X-Webhook-Signature` with `v1=` for all unexpired secrets) and send-time DNS resolution + IP pinning (`sendPinnedWebhookRequest`, 5s timeout, no redirects, truncated response snippets).
  - Attempts logged to `DeliveryAttempt` before sending (stale `PENDING` attempts marked `FAILED` on next run), full-jitter retries via BullMQ `moveToDelayed` + `DelayedError`, and `DeadLetter` creation on exhaustion or SSRF block.
  - Worker health server (`GET /healthz` on `WORKER_HEALTH_PORT`) and web health check (`GET /api/health`, PostgreSQL-only).
  - PostgreSQL-backed demo receiver (`POST /api/demo/receiver/[endpointId]`) and session-protected mode toggle (`PATCH /api/demo/receiver/[endpointId]`).
- **Observability, Dead-Letter Replay & Read-Only Demo:**
  - `GET /api/metrics`: `queueDepth`, `pausedCount`, `successRate`, `p95LatencyMs`, `openDeadLetterCount`.
  - `GET /api/deliveries` & `GET /api/deliveries/[id]`: filterable delivery history and per-attempt inspection.
  - `GET /api/dead-letters`, `POST /api/dead-letters/[id]/replay`, `POST /api/dead-letters/replay-all`: transactional replay for `ACTIVE` endpoints (`enqueuedAt = null`, `runNumber` incremented).
  - Dashboard views (`/dashboard`, `/dashboard/deliveries`, `/dashboard/dead-letters`) and public read-only `/demo` view backed by seeded `demo-user` data.
