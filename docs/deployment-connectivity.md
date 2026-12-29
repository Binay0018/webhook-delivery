# Deployment Connectivity: Vercel + Railway + S3

This is the secure connectivity reference for production deployment. It covers TLS, credentials, connection limits, region matching, and the boundary between the Vercel web app and the Railway worker/PostgreSQL/Redis services.

> **Implementation status:** Phase 2 implements OAuth, API keys, endpoints, signing-secret rotation, and the `Delivery.enqueuedAt` outbox column. Phase 3 implements `POST /api/events` ingestion with API-key auth, Zod validation, 256 KiB raw-body limit, tenant-scoped idempotency including concurrent races, and transactionally fanned-out `PENDING` deliveries with `enqueuedAt = NULL`; payloads are stored inline in PostgreSQL. The worker outbox dispatcher (~1s poll), periodic sweeper runner, delivery worker, demo receiver, and S3 integration arrive in later phases. S3 payload offload above 32 KiB is deferred to **Phase 7**. The connectivity decisions below are fixed now so every later phase matches the plan.

## Why there is no web-to-worker bridge

Earlier drafts used an HTTPS internal enqueue endpoint from Vercel to the worker so the web app could add jobs to Redis. That bridge has been **removed from the design**:

- It gave Vercel a second network dependency and an internal shared secret.
- A failure between the PostgreSQL commit and the bridge call lost the queue notification.
- It required either exposing the worker or adding a private overlay between Vercel and Railway.

Instead, **Vercel writes PostgreSQL only**. The committed `Delivery` row itself is the queue notification. The worker owns Redis exclusively and reads new work from PostgreSQL.

## Target topology

```text
                      ┌───────────────────────────────────────────────┐
                      │                Vercel (iad1)                  │
                      │  Next.js web app / serverless functions       │
                      │  - OAuth + sessions (Better Auth)             │
                      │  - dashboard, API keys, endpoints             │
                      │  - event ingestion API + future demo receiver │
                      │  PostgreSQL only — NO Redis client            │
                      └───────────────────────┬───────────────────────┘
                                              │ public TLS PostgreSQL
                                              │ sslmode=require, bounded pg pool
                                              ▼
  ┌───────────────────────────────────────────────────────────────────────────┐
  │                        Railway Hobby — US East                            │
  │                                                                           │
  │   ┌─────────────────────────────┐       ┌─────────────────────────────┐   │
  │   │  PostgreSQL 18 (private)    │◀─────▶│  Separate worker service    │   │
  │   │  source of truth            │       │  - outbox dispatcher (~1s)  │   │
  │   │  Event, Delivery (outbox),  │       │  - sweeper + leader lock    │   │
  │   │  endpoint secrets, keys     │       │  - BullMQ delivery worker   │   │
  │   └─────────────▲───────────────┘       │  - HMAC signing, retries    │   │
  │                 │ private               └──────────────┬──────────────┘   │
  │                 │                                      │ private          │
  │                 │                       ┌──────────────▼──────────────┐   │
  │                 │                       │  Redis 8.10 (private)       │   │
  │                 │                       │  BullMQ + leader lock       │   │
  │                 │                       │  AOF, noeviction, password  │   │
  │                 │                       └─────────────────────────────┘   │
  └─────────────────┼─────────────────────────────────────────────────────────┘
                    │                                     │
                    │ private                             │ HTTPS outbound
                    │                                     ▼
                    │                          Customer webhook endpoints
                    │
                    │                    ┌─────────────────────────────┐
                    └───────────────────▶│  AWS S3 (private, us-east-1)│
                                         │  large payloads / DLQ archive│
                                         │  (Phase 7; Phase 3 inline)   │
                                         └─────────────────────────────┘
```

Solid lines are production traffic. The worker connects to S3 over the public AWS endpoint with an IAM role, or later via a VPC endpoint if the worker is placed in AWS. The key rule is that **no arrow exists from Vercel to Redis or the worker**.

## 1. Regions and latency

| Component | Region | Notes |
| --- | --- | --- |
| Vercel functions | `iad1` (Washington, D.C.) | Closest Vercel region to Railway US East. |
| Railway project | US East | PostgreSQL, Redis, and worker in the same project/environment. |
| Worker → PostgreSQL/Redis | Private (`*.railway.internal`) | Avoids public egress, internet jitter, and TLS termination hops. |
| Vercel → PostgreSQL | Public TLS endpoint | Cross-provider traffic; requires `sslmode=require` (or stricter). |
| S3 bucket | `us-east-1` | Private bucket, Block Public Access enabled. |

Keep all Railway services in the same environment so private DNS (`postgres.railway.internal`, `redis.railway.internal`) resolves. Moving the worker to another region adds cross-region database round trips to every attempt and retry.

## 2. Vercel → PostgreSQL

- Use Railway PostgreSQL's **public** connection URL on Vercel. Never use `*.railway.internal` from Vercel; it only resolves inside Railway.
- Require TLS: append `sslmode=require` (or `verify-full` once a CA is pinned). Reject plaintext connections.
- Vercel serverless functions can scale horizontally, so cap each process's pool. `DATABASE_POOL_MAX=3` is the default production value.
- Use a dedicated runtime role with only the DML privileges the web app needs (`SELECT/INSERT/UPDATE/DELETE` on application tables). Migrations should run from CI or the worker release step using a separate migration role.
- `src/lib/db.ts` creates one `pg` pool per process through `@prisma/adapter-pg`, bounded by `DATABASE_POOL_MAX`. Do not create ad-hoc clients per request.

### Vercel has no Redis dependency

- `src/lib/env.ts`'s web schema (`parseEnv`) does **not** include `REDIS_URL`.
- Vercel environment variables must not include `REDIS_URL` or `REDIS_PASSWORD`. There is nothing in the web runtime to consume them.
- `src/worker/redis.ts`, `queue.ts`, and `sweeper.ts` are worker-only modules and are never imported by `src/app` or `src/lib` web code.
- Any future web health endpoint checks PostgreSQL only (`SELECT 1` or equivalent). It must **never** ping Redis.
- The future demo receiver deduplicates using PostgreSQL uniqueness/state (for example, a unique key tied to the delivery/event/attempt or a transactional claim), not Redis. Redis is not assumed to be reachable from Vercel.

## 3. PostgreSQL 18

- Apply migrations with `prisma migrate deploy` in a release/CI step. Never use `migrate dev` in production.
- Use Railway's private URL for the worker (`postgres.railway.internal`) and the public TLS URL only for Vercel and authorized operators.
- Back up regularly (Railway Hobby automated backups are not a substitute for tested restores).
- Keep `DATABASE_POOL_MAX=3` on Vercel and `10` on the worker unless Railway's connection limit requires lower values.
- Never log `DATABASE_URL`, connection strings, SQL parameters containing secrets, or full webhook payloads.

## 4. PostgreSQL outbox: Vercel → worker handoff

### Write path (web app)

Ingest, replay, and re-enable write PostgreSQL rows and leave the outbox marker unset:

```text
Event + Delivery(status = PENDING, nextAttemptAt <= now, enqueuedAt = NULL)
Endpoint.status = ACTIVE
User.isDemo = false
```

- **Ingest** (`POST /api/events`, Phase 3, implemented): after API-key auth, Idempotency-Key/Zod validation, and the 256 KiB raw-body check, one transaction inserts `Event` and fans out `Delivery` rows for **all** tenant endpoints (including `DISABLED` and `AUTO_DISABLED`, whose rows stay paused because they are not `ACTIVE`) with `enqueuedAt = NULL`, `status = PENDING`, and `nextAttemptAt = now`. The raw request body is stored byte-for-byte inline in `Event.payload` (`payloadS3Key = NULL` until Phase 7), and `requestHash` is SHA-256 of the raw bytes. Success is `202`. The unique `(userId, idempotencyKey)` index arbitrates concurrent requests: a same-hash duplicate returns the existing event + `Idempotent-Replayed: true` without creating new deliveries; a different hash returns `409`.
- **Replay** (later phase): creates/rearms pending delivery rows with `enqueuedAt = NULL` for `ACTIVE` endpoints.
- **Re-enable** (Phase 2, implemented): one transaction sets the endpoint to `ACTIVE`, resets `consecutiveFailures` and disabled metadata, and executes `Delivery.updateMany({ status: PENDING, endpointId }, { enqueuedAt: null })`.
- The web app makes **no Redis call and no call to the worker**. Once the transaction commits, the request is done.

Schema support is already migrated:

- `Delivery.enqueuedAt TIMESTAMP(3) NULL`
- Partial index:
  ```sql
  CREATE INDEX "Delivery_outbox_due_idx"
    ON "Delivery"("nextAttemptAt", "id")
    WHERE "enqueuedAt" IS NULL AND "status" = 'PENDING';
  ```

### Dispatch path (worker)

The **outbox dispatcher** runs inside the Railway worker (implementation in the worker phase, roughly every 1 second):

1. Select due rows using the partial index:
   - `status = 'PENDING'`
   - `enqueuedAt IS NULL`
   - `nextAttemptAt <= now()`
   - endpoint `status = 'ACTIVE'`
   - owner `isDemo = false`
   - ordered by `(nextAttemptAt, id)`, bounded batch (keyset pagination for backlog).
2. Enqueue each row into BullMQ using its deterministic job ID:
   - `delivery-<deliveryId>-run-<runNumber>` (no `:` allowed).
3. After BullMQ accepts the add, set `enqueuedAt = now()` on that delivery row. If the add fails, leave `enqueuedAt = NULL` so the next tick retries. The database row remains the source of truth.
4. Duplicate adds with the same job ID are idempotent because BullMQ ignores an existing job with the same ID. If a stale terminal job with that ID is retained, the dispatcher must remove it and re-add it; this is the same rule the sweeper applies.

Disabled and auto-disabled endpoints are excluded, so their pending rows stay paused and untouched. Re-enabling resets `enqueuedAt = NULL`, and the next dispatcher tick resumes them without the web app touching Redis.

**Recorded for the worker phase — shared job helper:** the outbox dispatcher and sweeper MUST use one shared `ensureDeliveryJob`-style helper rather than duplicating remove-then-add logic. Rule: deterministic ID missing → add; retained job state `completed`/`failed` → remove, then add the same ID (handling an auto-removal race); `waiting`/`delayed`/`active`/`waiting-children` → skip. The existing implementation is `ensureDeliveryJob` in `src/worker/sweeper.ts`; extract it to a shared worker module when building the dispatcher. This is also recorded in `README.md` and in the `src/worker/sweeper.ts` comment.

### Sweeper (lost-job recovery)

The sweeper core already exists in `src/worker/sweeper.ts`; the periodic leader-locked runner is added in the worker phase.

- Runs every 30s using a Redis leader lock so only one worker sweeps.
- Default grace: 60s. Only rows with `nextAttemptAt <= now - grace` are considered.
- Same filters as dispatch: `PENDING`, non-demo, endpoint `ACTIVE`. Keyset scan ordered by `(nextAttemptAt, id)`, batch size 100.
- If no job exists with the deterministic ID: add it with the same ID.
- If the retained job state is `completed` or `failed`: remove it, then add the same ID (shared helper with the dispatcher).
- If the state is `waiting`, `delayed`, `active`, or `waiting-children`: skip.
- Job retention is bounded (`removeOnComplete` 1000, `removeOnFail` 5000) only as a memory safeguard; PostgreSQL remains authoritative.

### Delivery, retry, and auto-disable ownership

- The worker runs each HTTP attempt, signs headers, checks response/timeout, records `DeliveryAttempt`, and updates delivery state.
- On failure before the 8-attempt budget, the worker persists the next delay and reschedules with BullMQ `moveToDelayed` + `DelayedError`. BullMQ `attempts` stays `1`; `Delivery.attemptCount` is authoritative.
- After 5 consecutive dead-lettered deliveries for an endpoint, the worker sets endpoint `AUTO_DISABLED` (worker phase). Pending rows remain and become paused until re-enable.
- The outbound scheduling rate limit (per-customer Redis token bucket: burst 10, refill 5 tokens/s, delays but never drops) also runs inside the worker, because Vercel has no Redis access.

### Why polling every second is acceptable

The partial index contains only un-enqueued pending rows, so the poll is tiny in steady state. With a bounded batch and keyset pagination, sustained backlog drains without loading all rows into memory. Worst-case extra latency before the first attempt is about one dispatcher tick (~1s) plus queue wait. If throughput later requires it, PostgreSQL `LISTEN/NOTIFY` can wake the worker while keeping the same outbox table as the source of truth.

## 5. Redis 8.10 (worker-only)

Redis is reachable only from the Railway worker over the private network.

Required production configuration:

- Password authentication (`requirepass`), URL includes the password; never expose a public TCP proxy.
- `maxmemory-policy noeviction` — evicting BullMQ keys would silently lose or corrupt jobs.
- AOF persistence: `appendonly yes`, `appendfsync everysec`, stored on a persistent volume.
- TLS via `rediss://` if the connection crosses an untrusted network (optional on Railway private networking; required for any public endpoint, which should not exist).

Startup assertions in the worker (worker phase):

- `parseWorkerEnv()` requires `REDIS_URL` and rejects non-`redis://`/`rediss://` schemes.
- On startup, verify `maxmemory-policy === "noeviction"` and AOF is enabled (`appendonly === "yes"`). Fail fast on mismatch instead of running with unsafe eviction settings.
- BullMQ requires `maxRetriesPerRequest: null` on its ioredis connection (`src/worker/redis.ts`).

Web/Vercel must not have `REDIS_URL` set. The web environment parser ignores it entirely.

## 6. Secrets and environment variables per service

| Variable | Vercel web | Railway worker | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | `production` | `production` | `APP_URL` must be HTTPS in production. |
| `APP_URL` | public HTTPS origin | public HTTPS origin | Better Auth `baseURL`/trusted origin; the shared worker env schema also requires it. |
| `DATABASE_URL` | Railway public TLS URL (`sslmode=require`) | Railway private URL | Different network paths, same database. |
| `DATABASE_POOL_MAX` | `3` | `10` | Tune to Railway limits. |
| `REDIS_URL` | **do not set** | `redis://…@redis.railway.internal:6379` | Worker-only; web schema has no Redis field. Official Redis image with `/data` volume, `appendonly yes`, `maxmemory-policy noeviction`, and `CONFIG GET` allowed. |
| `BETTER_AUTH_SECRET` | required (min 32 chars) | required (min 32 chars) | Shared env schema; generate with `openssl rand -hex 32` and use the same value on both services. |
| `ENCRYPTION_KEY` | required | required | Base64 32 bytes (`openssl rand -base64 32`). Web encrypts new secrets; worker decrypts for signing. Same value in both. |
| `SIGNING_SECRET_OVERLAP_HOURS` | `24` (0–720) | same | Rotation overlap; 0 is valid. |
| `ALLOW_LOCALHOST_WEBHOOKS` | `false` | `false` | Env validation rejects `true` in production. |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | optional pair | not needed | OAuth provider. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | optional pair | not needed | OAuth provider. |
| `DELIVERY_*`, `SWEEPER_*`, `WORKER_*` | ignored | set | Retry/sweeper/worker tuning. |
| `PORT` | platform-managed | `3001` | Railway health-check port; worker binds `/healthz` to `PORT` when set, otherwise `WORKER_HEALTH_PORT`. |
| `AWS_REGION`, `S3_BUCKET` | not needed | set in Phase 7 | Phase 3 stores payloads inline; later S3 offload uses IAM role over static keys. |

Removed from the design: `INTERNAL_ENQUEUE_SECRET` (the HTTPS bridge no longer exists) and any Vercel Redis variables.

Credential handling rules:

- Use separate values per environment (local vs production).
- Never commit `.env`; use the hosting provider's encrypted environment store.
- Rotate `BETTER_AUTH_SECRET` by invalidating sessions; rotating `ENCRYPTION_KEY` requires re-encrypting `EndpointSecret` ciphertexts in a planned migration because the key is not stored alongside the data.
- API keys are shown once and stored as SHA-256 hashes; signing secrets are encrypted AES-256-GCM and never returned after creation/rotation.

## 7. S3 (Phase 7; Phase 3 stores payloads inline)

Phase 3 keeps every accepted payload (up to the 256 KiB request cap) inline in `Event.payload` with `payloadS3Key = NULL`; no S3 client or AWS env var is used by the web app yet. The connectivity plan for Phase 7 is unchanged:

- Private bucket, Block Public Access enabled, SSE enabled.
- In Phase 7, move payloads above 32 KiB and dead-letter archives to S3 under request-owned unique keys; keep raw-body signing byte-for-byte compatible.
- Use an IAM role/policy scoped to the bucket; avoid static keys where possible.
- If a payload upload fails after the database transaction failed/rolled back, delete the losing object best-effort.

## 8. Post-deploy smoke checks

1. `https://<app>/` returns 200; `/sign-in` renders.
2. `GET https://<app>/api/endpoints` without a session returns `401`.
3. OAuth callback URLs in GitHub/Google point at `https://<app>/api/auth/callback/{github,google}`.
4. Sign in, create an endpoint, and verify a new `Endpoint` and encrypted `EndpointSecret` row exist in PostgreSQL.
5. Create an API key and `POST /api/events` with `Authorization: Bearer whk_...` and `Idempotency-Key`; expect `202`, verify the `Event` row has inline `payload`, `payloadS3Key IS NULL`, and `Delivery` rows exist for all tenant endpoints with `status = 'PENDING'` and `enqueuedAt IS NULL`. Retrying the same key/body returns `202` with `Idempotent-Replayed: true`; a different body returns `409`.
6. Confirm Vercel environment variables contain no `REDIS_URL` and no bridge secret.
7. After the worker phase: create a pending delivery with `enqueuedAt = NULL`, confirm the outbox dispatcher sets `enqueuedAt` and adds the BullMQ job within about 1–2 seconds, and confirm killing Redis/worker state is repaired by the sweeper.

## 9. Residual risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Vercel public database traffic crosses the internet | Enforce `sslmode=require`/`verify-full`, strong DB credentials, restricted runtime role, no public read access beyond the DB proxy endpoint. |
| Serverless connection bursts exhaust PostgreSQL connections | Small per-process pool (`DATABASE_POOL_MAX=3`), same-region deployment, Railway connection limits, monitor connection counts. |
| Outbox dispatcher latency or downtime | Dispatcher runs continuously in the worker; failed adds stay `enqueuedAt = NULL` for the next tick; sweeper repairs lost jobs after restarts. First-attempt latency includes up to ~1s poll time. |
| Dispatcher polling load | Partial index on only un-enqueued pending rows, bounded batch, keyset pagination. |
| Worker crash mid-attempt | Row stays `PENDING`; BullMQ stalled-job recovery plus sweeper deterministic-ID repair re-enqueue. |
| Redis data loss | `noeviction`, AOF everysec, persistent volume, password auth, private network, startup assertions; PostgreSQL can rebuild queue state for pending deliveries. |
| Inline payload growth in PostgreSQL | Hard 256 KiB raw-body cap per event until Phase 7; Phase 7 moves payloads above 32 KiB to private S3. |
| Signing secret exposure | AES-256-GCM encryption at rest, show-once plaintext, rotation with configurable overlap, no secret logging. |
| DNS rebinding / SSRF | Creation-time URL checks are not sufficient; worker must resolve and vet every address at send time and pin the vetted lookup (no redirects, no proxy). |

## 10. Operational cautions

- Redis AOF everysec can lose up to about one second of acknowledged writes on host failure. Because PostgreSQL is authoritative, the sweeper/dispatcher can reconstruct missing BullMQ jobs for `PENDING` deliveries. `DeliveryAttempt` rows created just before a crash are reconciled by the worker's idempotent attempt handling in the worker phase.
- Railway private hostnames do not resolve from Vercel. Using `*.railway.internal` in Vercel is a deployment bug.
- Rotating `ENCRYPTION_KEY` is not a drop-in env change: existing ciphertexts must be re-encrypted. Plan a dual-key migration before rotating.
- If Railway changes its public database endpoint or CA, update Vercel's `DATABASE_URL` and redeploy.
- The demo tenant (`User.isDemo = true`) is read-only. Worker, outbox dispatcher, and sweeper must all exclude demo rows, and API mutation routes reject demo sessions with `403`.
