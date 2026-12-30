# Webhook Delivery Service

A production-style, multi-tenant webhook delivery service built phase by phase. Customers authenticate with OAuth, manage endpoints and API keys, and ingest events that are fanned out, signed, retried with jitter, dead-lettered, and replayed.

> **Current status (after Phase 7):** Phases 1–7 are implemented and tested. This includes OAuth with verified-email account linking, API keys, endpoints with encrypted signing secrets and rotation overlap, `POST /api/events` ingestion with API-key auth, Zod validation, a 256 KiB raw-body limit and tenant-scoped idempotency, a PostgreSQL-first outbox, a separate BullMQ worker with HMAC-SHA256 signing, send-time SSRF protection, timeouts and no redirects, retries and dead-lettering, observability APIs, dashboard viewers, replay one/all, a Postgres-backed read-only demo receiver, production Docker/CI/CD hardening, and optional S3-compatible storage for large payloads, dead-letter archives, tenant-checked presigned URLs, and orphan cleanup. **Vercel is PostgreSQL-only for queueing:** the web app has no Redis env setting or Redis client.
>
> **Still deferred:** per-customer Redis rate limiting and automatic 5-failure auto-disable transitions are Phase 8, and k6 load tests / OpenAPI docs are Phase 9. S3 storage is an optional feature gate; deployments without storage configured keep the inline-only behavior and continue working unchanged. Production deployment is documented in [`docs/production-deployment.md`](docs/production-deployment.md).

## Repository layout

```text
webhook-delivery/
├── .github/workflows/
│   ├── ci.yml                        # CI: migrate, seed, lint, typecheck, tests, build, Docker checks
│   └── deploy.yml                    # main-only CD: migrate, deploy Railway worker, deploy Vercel web
├── docs/
│   ├── deployment-connectivity.md    # Secure Vercel + Railway connectivity and outbox design
│   └── production-deployment.md      # Pricing, env vars, OAuth callbacks, dashboard setup, rollback
├── prisma/
│   ├── migrations/                   # 5 committed migrations (init through Phase 7 storage-key indexes)
│   ├── schema.prisma
│   └── seed.ts
├── src/
│   ├── app/
│   │   ├── api/auth/[...all]/route.ts        # Better Auth handler
│   │   ├── api/api-keys/…                    # list/create, revoke
│   │   ├── api/endpoints/…                   # CRUD, disable, enable, rotate secret
│   │   ├── api/events/route.ts               # API-key event ingestion
│   │   ├── api/events/[id]/payload/route.ts  # ownership-checked presigned payload URL
│   │   ├── api/health/route.ts               # PostgreSQL-only web health check
│   │   ├── api/metrics/route.ts              # tenant metrics
│   │   ├── api/deliveries/…                  # list/detail/attempts
│   │   ├── api/dead-letters/…                # list/replay one/replay all/archive presign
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
│   │   ├── dead-letters/archive.ts           # DLQ JSON archive, retry + pending sweep
│   │   ├── storage/s3.ts                     # S3 SDK v3 adapter, config, key builders
│   │   ├── storage/downloads.ts              # ownership-checked presigned URL services
│   │   ├── storage/orphan-cleanup.ts         # reference-checked orphan object cleanup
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
├── docker/garage.toml                        # local single-node Garage v2.6.0 configuration
├── docker-compose.yml                        # local PostgreSQL 18 + Redis 8.10.5 + Garage S3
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
                  Large payloads / DLQ archives ──▶ Private S3-compatible bucket (optional, Phase 7)
```

- **PostgreSQL is the source of truth.** Events, ownership, delivery state, and storage keys are durable before Redis sees anything.
- **Vercel never touches Redis.** It writes PostgreSQL only. `REDIS_URL` is not part of the web environment schema, and `src/worker/` is not imported by any web route. Vercel may access private S3 for offload uploads and presigned download URL generation when Phase 7 storage is enabled.
- **The worker owns Redis.** The outbox dispatcher polls due `PENDING` deliveries with `enqueuedAt IS NULL` about every second and enqueues them using deterministic job IDs. The sweeper repairs lost jobs. The worker also performs HTTP deliveries, retries, dead-lettering, S3 payload reads/DLQ archive writes, pending-archive retries, and orphan cleanup; per-customer rate limiting and automatic auto-disable transitions are scheduled for Phase 8.
- **S3 is an optional feature gate.** When `AWS_REGION` and `S3_BUCKET` are unset, every accepted payload stays inline in `Event.payload` (up to the 256 KiB request limit), `payloadS3Key` stays `NULL`, DLQ archiving/presigned storage URLs report storage unavailable, and the app/worker boot and deliver normally. When enabled, raw bodies **strictly larger than 32 KiB** and DLQ archives go to the private bucket; bodies at or below 32 KiB remain inline. PostgreSQL remains the source of truth for metadata, ownership, and keys.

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
| Idempotency | `POST /api/events` returns `202`; duplicate matching `(userId, Idempotency-Key)` and raw-body SHA-256 returns `202` + `Idempotent-Replayed: true`; differing hash returns `409`; keys are tenant-scoped, so another tenant's key/event is never visible (cross-tenant ID lookups return `404`); max raw body 256 KiB; bodies >32 KiB offload to S3 when storage is configured, otherwise all payloads stay inline; a losing idempotent upload is deleted best-effort. |
| Event ingestion | `POST /api/events` uses `Authorization: Bearer whk_...` and `Idempotency-Key`; JSON body `{ "type": "...", "payload": { ... } }`; raw body is stored byte-for-byte (inline in `Event.payload` or in S3 at `events/<eventId>` when >32 KiB and configured); one transaction inserts the Event and fans out `PENDING` Deliveries (`enqueuedAt = null`) to every endpoint for the tenant, including disabled/auto-disabled endpoints (their rows stay paused). No Redis/worker call. |
| S3 storage / DLQ archive | Optional feature gate on `AWS_REGION` + `S3_BUCKET`. Raw bodies strictly >32 KiB go to private `events/<eventId>` byte-for-byte; <=32 KiB stay inline. Worker verifies size, reconstructs exact bytes for HMAC, and archives dead letters as JSON at `dead-letters/<deliveryId>/run-<runNumber>.json` with retry + pending sweep. Storage read/config failures delay/retry deliveries as our infrastructure fault without an attempt row, attempt-count increment, DLQ, or auto-disable count. Presigned GET URLs require tenant ownership and short TTL; hourly leader-locked orphan cleanup deletes unreferenced objects older than 24h. Local/CI uses Garage v2.6.0; production uses a private managed bucket. Roll out worker storage first (`s3Configured=true`), then web. |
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
- **Inline payloads (Phase 3 baseline):** `Event.payload` holds the raw bytes, `payloadS3Key = null`, and `payloadSize = raw byte length`. Phase 7 adds the optional >32 KiB S3 offload path without changing this behavior when storage is not configured.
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

## Phase 7 features: S3 offload, archives, presigned URLs, orphan cleanup

### Optional storage and no-S3 compatibility

S3-compatible storage is enabled only when **both** `AWS_REGION` and `S3_BUCKET` are set. With neither set, the web app and worker start and behave exactly as before: every accepted body up to 256 KiB stays inline in PostgreSQL, existing inline events deliver normally, and no S3 network call is made. This means merging Phase 7 to `main` does not break a live deployment that has no bucket configured. Partial configuration is rejected at startup: `AWS_REGION`/`S3_BUCKET` must be paired, static `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` must be paired (or both omitted for an IAM role), and `S3_ENDPOINT` must be an absolute `http(s)` URL and requires bucket/region. `S3_FORCE_PATH_STYLE` defaults to `false`, `S3_PRESIGN_EXPIRES_SECONDS` defaults to `300` (60–3600), and `STORAGE_RETRY_DELAY_MS` defaults to `30000` (100–3,600,000).

**Production storage model:** PostgreSQL remains the source of truth for users, events, endpoint subscriptions, deliveries, attempts, dead letters, ownership, and storage keys. Object storage holds only two kinds of private bytes: raw event bodies strictly larger than **32 KiB** (`events/<eventId>`) and JSON dead-letter archives (`dead-letters/<deliveryId>/run-<runNumber>.json`). Small bodies (`<= 32 KiB`) remain inline. The bucket must be private (Block Public Access on, default SSE), with an IAM identity scoped to `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on objects and `s3:ListBucket` on the bucket/prefixes. AWS S3 (`us-east-1` reference) needs no endpoint; R2/B2/other S3-compatible providers use `S3_ENDPOINT` and usually `S3_FORCE_PATH_STYLE=true`. Local development and CI use maintained **Garage v2.6.0** (`dxflrs/garage:v2.6.0`) via Docker Compose on `http://localhost:3900` with a dev-only `webhook-delivery-local` bucket; production never uses the Garage container.

### Ingestion offload

- `POST /api/events` still authenticates the API key, validates `Idempotency-Key` and JSON, and enforces the 256 KiB raw-body limit. Byte length is the exact raw UTF-8 body length.
- Bodies **strictly greater than 32,768 bytes** are uploaded first to a request-owned UUID key `events/<eventId>`; the DB transaction then inserts `Event.payload = NULL`, `payloadS3Key = key`, and `payloadSize = raw byte length`. Exactly 32,768 bytes stays inline (`payloadS3Key = NULL`).
- An S3 upload failure returns `503 { "error": { "code": "storage_unavailable", ... } }` and writes no event/deliveries (our infrastructure fault, not a validation failure).
- On DB rollback, upload failure cleanup, or losing an idempotency race, the request deletes its own uploaded object best-effort; if that deletion fails, the orphan sweep later removes it after the grace period.
- Without S3 configured, >32 KiB bodies are stored inline unchanged.

### Worker delivery and storage-failure ownership

- Before creating a `DeliveryAttempt`, the worker loads the raw bytes: inline `Event.payload` or `payloadS3Key` from S3, verifying byte length equals `Event.payloadSize`. Signing and delivery use those exact bytes, so HMAC signatures are identical for inline and offloaded events.
- If S3 is not configured on the worker, the object read fails, or the size mismatches, the worker treats this as **our storage failure**: it updates `Delivery.nextAttemptAt` and `lastError`, schedules the BullMQ job with `moveToDelayed` + `DelayedError`, and returns `storage_retry_scheduled`. It creates **no `DeliveryAttempt` row**, does **not** increment `attemptCount`, does **not** dead-letter, and does **not** increment endpoint auto-disable failures. The same delivery succeeds when storage becomes available/configured.
- Existing inline rows continue to deliver when S3 is configured on the worker.

### Dead-letter archive

- On dead-lettering (max attempts exhausted or SSRF-blocked), the worker writes a JSON archive containing event/delivery metadata, dead-letter reason, all attempts for the run, and the raw payload as UTF-8 text (plus byte size). Upload failures are retried inline (default 3 attempts with 500 ms delay) and never change delivery/attempt state.
- If archiving still fails, `DeadLetter.archiveS3Key` stays `NULL`. The worker's leader-locked sweeper periodically calls `archivePendingDeadLetters` to retry open dead letters whose archive is missing, reloading offloaded payload bytes from S3 when needed.
- Archive keys and payload keys are unique nullable indexes (`Event_payloadS3Key_key`, `DeadLetter_archiveS3Key_key`, additive migration `20261230120000_phase7_storage_key_indexes`).

### Presigned downloads (ownership first)

- `GET /api/events/[id]/payload` and `GET /api/dead-letters/[id]/archive` require a signed-in session and `withApiAuth`. The service first queries by `(id, userId)`: missing or cross-tenant IDs return `404`, never a URL. Only after ownership does it check storage: no S3 config → `503 storage_unavailable`; inline event → `409 payload_not_offloaded`; unarchived dead letter → `409 archive_not_available`.
- Success returns `{ url, expiresAt }` with `Cache-Control: no-store`; the presigned GET URL expires after `S3_PRESIGN_EXPIRES_SECONDS` (default 300s).

### Orphan cleanup

- Ingestion best-effort deletes its own object on rollback/duplicate. The worker additionally runs an hourly leader-locked cleanup under `webhook-delivery:orphans:leader`.
- Cleanup lists objects under `events/` and `dead-letters/`, skips objects newer than the 24-hour grace period, queries PostgreSQL in batches for `Event.payloadS3Key` and `DeadLetter.archiveS3Key`, and deletes only unreferenced objects. DB-referenced objects and recent uploads are always preserved.

### Rollout order and CI/CD

Worker storage access must be configured and verified **before** the web app starts offloading. GitHub Actions `deploy.yml` therefore runs migrations, deploys the Railway worker, then deploys Vercel web. For a manual toggle: (1) create the private bucket/IAM identity, (2) set storage env on the Railway worker and deploy; confirm `worker_started` log has `"s3Configured":true`, (3) only then set the same values on Vercel web and deploy. Enabling web early cannot lose events—deliveries wait as storage retries—but they will not make progress until the worker is configured. When rolling back, disable storage on web first; keep worker storage access until all existing `payloadS3Key`/`archiveS3Key` rows are drained or migrated.

Local/CI Compose includes `garage`; `.env.example` contains matching dev-only endpoint/region/bucket/credentials. Run `npm run infra:up` before integration tests. Tests target only `http://localhost:3900` with fixed local credentials and clean up their objects; `tests/integration/events.test.ts` explicitly unsets S3 env to prove the no-S3 inline path.

## Prerequisites

- **Node.js 24 LTS** (CI pins `24.24.0`; `engines` accepts `>=24 <25`)
- **npm 11**
- **Docker Desktop** with Docker Compose v2 (local PostgreSQL 18, Redis 8.10.5 and Garage S3 for development/tests; not needed for web-only production)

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

### 3. Start PostgreSQL 18, Redis 8.10.5 and Garage S3

```bash
npm run infra:up
docker compose ps
```

PostgreSQL, Redis, and Garage should all show `healthy`. Redis starts with a password, AOF persistence (`appendfsync everysec`), and `maxmemory-policy noeviction`. Garage provides the private local S3-compatible bucket `webhook-delivery-local` on `http://localhost:3900` for Phase 7 offload/archive/presign tests and local development. Redis is used only by integration tests and the separate worker; the web app never connects to it.

Verify Redis and Garage:

```bash
docker compose exec -T redis redis-cli -a webhook-redis-dev CONFIG GET maxmemory-policy
docker compose exec -T redis redis-cli -a webhook-redis-dev CONFIG GET appendonly
docker compose exec -T garage /garage health
```

Expected Redis values: `noeviction` and `yes`; Garage reports `Cluster health: HEALTHY`.

### 4. Apply migrations and seed the demo tenant

```bash
npm run db:deploy
npm run db:seed
```

Five migrations are applied: the initial schema, the Phase 2 outbox/auth/endpoints migration, the Phase 4 demo-receiver receipts migration, the Phase 3 endpoint event-type subscriptions migration, and the Phase 7 storage-key unique-index migration. Seed summary:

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
| `AWS_REGION`, `S3_BUCKET` | unset | optional | optional | Phase 7 feature gate: both must be set to enable S3 offload/archives, or both omitted for inline-only mode. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | unset | optional | optional | Static credentials; optional when an IAM runtime role is available, but must be paired (both or neither). |
| `S3_ENDPOINT` | unset | optional | optional | Absolute `http(s)` URL for S3-compatible services (e.g. `http://localhost:3900` for Garage); requires bucket + region. Leave unset for AWS S3. |
| `S3_FORCE_PATH_STYLE` | `false` | optional | optional | `true` for local Garage/custom S3-compatible endpoints; `false` for AWS S3. |
| `S3_PRESIGN_EXPIRES_SECONDS` | `300` | optional | optional | Presigned GET URL TTL, `60`–`3600`. |
| `STORAGE_RETRY_DELAY_MS` | `30000` | ignored | optional | Delay before retrying our own S3 read/config failure without consuming an attempt, `100`–`3600000`. |

## API response conventions

- Success responses return JSON objects such as `{ apiKeys }`, `{ apiKey, secret }`, `{ endpoints }`, `{ endpoint }`, `{ endpoint, signingSecret, secretId, overlapUntil }`, or `{ event }` (ingestion, `202`; replay adds `Idempotent-Replayed: true`).
- Errors always use `{ "error": { "code": "...", "message": "..." } }`.
- `400` invalid JSON, `401` unauthenticated/invalid API key, `403` demo read-only or invalid Origin, `404` missing or cross-tenant resource, `409` conflict (revoked API key, idempotency body mismatch, `payload_not_offloaded`, `archive_not_available`), `413` oversized body (management 16 KiB, event ingestion 256 KiB), `422` validation error, `500` unexpected error with no internals leaked, `503 storage_unavailable` when S3 is required but not configured/unavailable.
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
| `npm run infra:up` / `down` / `logs` | Local PostgreSQL 18 + Redis 8.10.5 + Garage S3 Compose helpers. |

Jest runs through `node --experimental-vm-modules node_modules/jest/bin/jest.js`. Better Auth ships ESM; on Node 24 this flag exposes the VM module APIs Jest uses to load ESM through native `require(esm)`. Prisma's generated client remains CJS (`moduleFormat = "cjs"`).

## Data model changes in Phase 2

- `Delivery.enqueuedAt DateTime?` — outbox dispatch marker. `null` means not yet enqueued by the worker dispatcher. Partial index `Delivery_outbox_due_idx` on `(nextAttemptAt, id) WHERE enqueuedAt IS NULL AND status = 'PENDING'`.
- Everything else from Phase 1 remains: Better Auth models, `ApiKey` (hash + prefix, revocation), `Endpoint` statuses, `EndpointSecret` (unique current via partial index), `DemoReceiver`, `Event`, `Delivery`, `DeliveryAttempt`, `DeadLetter`, plus the initial migration's check constraints and partial unique indexes.

The initial migration also enforces: one current secret per endpoint, one `OPEN` dead letter per delivery, payload source/size checks (1 byte–256 KiB), non-negative failures/latency, positive run/attempt numbers, and valid HTTP status ranges.

Phase 3 adds **no new migration**. `POST /api/events` uses the existing `Event` columns (`type`, `idempotencyKey`, `requestHash`, `payload`, `payloadS3Key`, `payloadSize`), the unique `(userId, idempotencyKey)` index, and the payload check constraints.

Phase 7 adds migration `20261230120000_phase7_storage_key_indexes` with unique nullable indexes `Event_payloadS3Key_key` and `DeadLetter_archiveS3Key_key` (multiple `NULL`s remain allowed). With storage configured, large raw bodies store `payload = NULL`, `payloadS3Key = events/<eventId>`, and `payloadSize = raw byte length`; dead-letter archives set `DeadLetter.archiveS3Key = dead-letters/<deliveryId>/run-<runNumber>.json`.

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
npm run test:unit        # 112 tests across 14 suites: job ID, backoff, env, crypto, signatures, SSRF fetch/URL, security headers, worker health/shutdown, Redis config, S3 config/keys, RTL homepage
npm run test:integration # 69 tests across 15 suites: sweeper, seed, API keys, endpoints, auth linking/Origin, event ingestion, origin guard, Phase 7 S3 ingestion/presign/cleanup, Phase 7 S3 worker/archives, worker delivery, demo receiver, observability/replay, Phase 5 HTTP API, health, E2E lifecycle
npm test                 # 181 tests across 29 suites
```

Integration tests require PostgreSQL, Redis, and Garage from Docker Compose and a valid `.env` (including the Phase 2 secrets and local S3 values). They use real Prisma/PostgreSQL, real Redis/BullMQ in the sweeper tests, and real local Garage S3 in the Phase 7 suites; S3 tests only target `http://localhost:3900` with fixed dev credentials and clean up objects/users they create. `tests/integration/sweeper.test.ts` now cleans only rows created by its own `sweeper-test-` user prefix instead of global `deleteMany({})`.

- `tests/integration/sweeper.test.ts` — enqueue-failure recovery, retained terminal job replacement, skip states, keyset pagination (real BullMQ worker).
- `tests/integration/seed.test.ts` — demo seed idempotency and counts.
- `tests/integration/api-keys.test.ts` — show-once secret, hash/prefix storage, authentication/`lastUsedAt`, revocation, validation, cross-tenant 404, demo read-only.
- `tests/integration/endpoints.test.ts` — encrypted current secret, tenant isolation, URL validation and loopback rules, update/disable/enable with outbox reset, rotation overlap 24h and 0h, demo read-only.
- `tests/integration/auth.test.ts` — Better Auth Prisma adapter init, anonymous session null, GitHub/Google OAuth redirect construction, Next route handler, API 401 guard; verified-email implicit account linking, provider-unverified and local-unverified rejection; foreign-Origin `403` on `/api/auth/sign-out` and management `POST` with allowed `APP_URL` origin succeeding.
- `tests/integration/events.test.ts` — `POST /api/events` API-key auth (missing/revoked/demo), Zod validation, 256 KiB boundary (`413` over limit, exact limit stored inline with S3 env explicitly unset to prove the no-S3 fallback), `202` + replay/idempotency conflict, concurrent-request race (real PostgreSQL unique index), transactional fan-out to active/disabled/auto-disabled endpoints with `enqueuedAt = null`, tenant isolation, and zero-endpoint acceptance.
- `tests/integration/s3-ingestion.test.ts` — exact 32 KiB inline threshold and 32 KiB + 1 byte S3 offload byte-for-byte, idempotent replay cleanup of losing upload, transaction-rollback cleanup of the uploaded object, `503 storage_unavailable` on upload failure with no DB row, explicit no-S3 fallback, tenant-checked short-lived presigned payload/archive URLs (`404` cross-tenant even without storage, `409` not offloaded/not archived, `503` no storage, `Cache-Control: no-store`), and orphan cleanup preserving referenced/recent objects while deleting old unreferenced ones.
- `tests/integration/s3-worker.test.ts` — inline delivery with S3 configured, offloaded delivery byte-for-byte + valid HMAC, S3 read outage delays via `DelayedError` across repeated failures with zero attempts/dead-letters and endpoint still `ACTIVE`, payload size mismatch delayed without consuming an attempt, missing worker S3 config never dead-letters and recovers once configured, DLQ archive transient-upload retry, and pending-archive sweep recovery.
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
- All five migrations are applied or up to date; both seed runs print identical summaries.
- ESLint, TypeScript, and production build exit 0. Build route table includes `/`, `/sign-in`, `/dashboard` (overview, endpoints, API keys, deliveries, dead letters), `/demo`, `/api/auth/[...all]`, `/api/health`, `/api/api-keys` (+ revoke), `/api/endpoints` (+ id, disable, enable, secrets/rotate), `/api/events`, `/api/events/[id]/payload`, `/api/metrics`, `/api/deliveries` (+ id/attempts), `/api/dead-letters` (+ replay/replay-all, `[id]/archive`), and `/api/demo/receiver/[endpointId]`.
- All 181 tests across 29 suites pass (112 unit across 14 suites; 69 integration across 15 suites).
- `npm audit --omit=dev` reports `found 0 vulnerabilities`.
- Next.js web output does not import `ioredis`/`bullmq` or read `REDIS_URL`.
- Production images build, both health probes return 200, and the worker exits 0 after SIGTERM with `worker_shutting_down` then `worker_stopped` logs.

## Deployment connectivity

Production plan:

- **Vercel** — Next.js web app pinned to `iad1` (Washington, D.C.); PostgreSQL-only.
- **Railway Hobby** — PostgreSQL 18, Redis 8, and the separate worker in Railway US East, ideally one project/environment so private `.railway.internal` DNS works.
- **S3-compatible private bucket** — optional Phase 7 feature: `us-east-1` AWS S3 (or a custom S3-compatible provider) for raw bodies >32 KiB and DLQ archives. Without `AWS_REGION` + `S3_BUCKET`, payloads stay inline in PostgreSQL and all existing behavior works unchanged.

Critical rules:

1. Vercel connects to Railway PostgreSQL over the **public TLS URL** (`sslmode=require`) with `DATABASE_POOL_MAX=3`.
2. Vercel has **no `REDIS_URL`, no Redis client, no worker bridge, no Redis health check, and no Redis demo dedupe**. Demo receiver dedupe uses PostgreSQL uniqueness/state. Vercel does use S3 only when Phase 7 storage is enabled (upload >32 KiB + presign after ownership check).
3. Railway worker connects to PostgreSQL and Redis over private networking; `parseWorkerEnv()` requires `REDIS_URL`.
4. Vercel only writes Event/Delivery rows (plus optional large-payload S3 objects). The worker's about-1s outbox dispatcher enqueues due `enqueuedAt IS NULL` `PENDING` rows for `ACTIVE`, non-demo endpoints; the sweeper repairs lost jobs, retries pending DLQ archives, and cleans orphaned S3 objects.
5. When enabling storage, configure/deploy the worker first and verify `worker_started` logs `s3Configured=true`, then enable the same values on Vercel web. CD deploys worker before web.

Full topology, TLS, credentials, connection budgets, Redis configuration, outbox design, and deployment checklist: [`docs/deployment-connectivity.md`](docs/deployment-connectivity.md). Managed production pricing, environment variables, OAuth callbacks, dashboard setup, health checks, and rollback: [`docs/production-deployment.md`](docs/production-deployment.md).

## Continuous integration and deployment

`.github/workflows/ci.yml` runs on push and pull request:

1. Checkout and Node `24.24.0` with npm cache
2. `npm ci`
3. Copy `.env.example` to `.env`
4. Start PostgreSQL 18, Redis 8.10.5 and Garage v2.6.0 S3 via Docker Compose and wait for health
5. Assert Redis `maxmemory-policy=noeviction` and `appendonly=yes`, and verify Garage health
6. Apply migrations to the development database, seed the demo tenant, create/migrate `webhook_delivery_test`
7. Validate Prisma schema, lint, typecheck, run all tests (unit + integration including local Garage S3), and build for production
8. Validate `docker-compose.prod.yml` with placeholder env values and build both production Docker images

`.github/workflows/deploy.yml` runs only after a successful `CI` workflow run for a push to `main` from this repository. It checks out the exact verified commit, runs `npm run db:deploy` with `PRODUCTION_DATABASE_URL`, deploys the Railway worker (`--service webhook-worker`) first, then deploys the Vercel web app. Worker-before-web ensures S3-reading/archiving worker code is live before web can offload large payloads. See [`docs/production-deployment.md`](docs/production-deployment.md).

## Phase boundary

Phases 1–7 are implemented. This covers Better Auth OAuth with verified-email account linking and Origin checks, session-protected dashboard, API key create/list/revoke, endpoint CRUD, URL safety validation, AES-256-GCM signing secrets with rotation overlap, PostgreSQL outbox, Redis-free web queue boundary, `POST /api/events` ingestion with API-key auth, Zod validation, 256 KiB limit, tenant-scoped idempotency including concurrent races, transactional fan-out, worker delivery with signing/SSRF protection/timeouts/no redirects/jittered retries/dead-lettering, observability APIs and dashboard views, replay one/all, read-only demo receiver, production Docker/CI/CD hardening, and optional Phase 7 S3-compatible offload above 32 KiB, DLQ JSON archives with retry/pending sweep, ownership-checked presigned URLs, and reference-checked orphan cleanup.

Not yet implemented: automatic 5-failure auto-disable transition and per-customer Redis rate limiting (Phase 8); k6 load tests / OpenAPI docs (Phase 9). S3 storage is optional; if `AWS_REGION` and `S3_BUCKET` are absent, all payloads up to 256 KiB stay inline in PostgreSQL. When present, only payloads strictly over 32 KiB and DLQ archives are stored in the private bucket while PostgreSQL remains the source of truth for events, deliveries, ownership, and storage keys.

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
