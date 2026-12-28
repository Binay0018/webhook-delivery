# Deployment Connectivity: Vercel + Railway + S3

This document is the secure connectivity reference for production deployment. It covers TLS, credentials, connection limits, region matching, and the boundary between the Vercel web app and the Railway worker/PostgreSQL/Redis services.

> **Implementation status:** Phase 1 documents this target topology and includes the local Docker Compose equivalents, environment schema, and Redis/PostgreSQL helpers. The worker process, authenticated enqueue bridge, HTTP API, and S3 integration are implemented in later phases. The decisions below are locked now so the Phase 2+ code matches the deployment plan.

## Target topology

```text
                 ┌──────────────────────────────────────────────┐
                 │              Vercel (iad1)                   │
                 │  Next.js web app / serverless functions      │
                 │  - OAuth, dashboard, POST /api/events        │
                 │  - demo receiver                             │
                 └───────┬──────────────────────────────┬───────┘
                         │                              │
        Public Postgres  │ TLS (sslmode=require)        │ HTTPS + Bearer secret
        endpoint         │                              │ (internal enqueue bridge)
                         ▼                              ▼
┌──────────────────────────────────────┐   ┌─────────────────────────────────────┐
│ Railway PostgreSQL 18 (US East)      │   │ Railway worker service (US East)    │
│ public TCP proxy + TLS               │◀──│ - long-running BullMQ Worker        │
│                                      │   │ - sweeper runner                    │
│ private: postgres.railway.internal   │   │ - enqueue bridge (HTTPS)            │
└──────────────────────────────────────┘   │ - delivery retries / DLQ / disabling│
                                           └──────┬──────────────────────┬───────┘
                                                  │ private network      │ private network
                                                  ▼                      ▼
                                   ┌──────────────────────┐   ┌──────────────────────┐
                                   │ Railway Redis 8.10.5 │   │ AWS S3 (us-east-1)   │
                                   │ noeviction + AOF     │   │ private bucket       │
                                   │ NO public TCP proxy  │   │ large payloads / DLQ │
                                   └──────────────────────┘   └──────────────────────┘
```

The key rule: **Redis is reachable only from inside the Railway project/environment.** Vercel talks to PostgreSQL over TLS and asks the worker to enqueue jobs over an authenticated HTTPS bridge.

## Quick reference

| Connection | Source | Destination | Transport / security | Credential holder |
| --- | --- | --- | --- | --- |
| Web → PostgreSQL | Vercel functions (`iad1`) | Railway Postgres public endpoint (US East) | `postgresql://...?sslmode=require` over public TLS, max pool 3 | Vercel env |
| Worker → PostgreSQL | Railway worker (US East) | `postgres.railway.internal:5432` | Railway private network, pool 10 | Railway worker env |
| Worker → Redis | Railway worker (US East) | `<redis-service>.railway.internal:6379` | Railway private network + Redis password; no public proxy | Railway worker env only |
| Web → Redis | — | — | **Forbidden.** No private route and no TLS on Railway's default public Redis endpoint. | Never placed in Vercel env |
| Web → Worker bridge | Vercel functions | `https://<worker-domain>/internal/enqueue` | HTTPS (Railway edge certificate) + `Authorization: Bearer INTERNAL_ENQUEUE_SECRET` | Vercel + Railway env |
| Worker → S3 | Railway worker | Private S3 bucket, `us-east-1` | HTTPS AWS SDK v3; least-privilege IAM; Block Public Access | Railway worker env (or IAM role if available) |

## 1. Region matching

Latency and private networking both depend on placement.

- **Vercel:** pin production functions to **`iad1` (Washington, D.C., US East)**. This is Vercel's default region, but set it explicitly in the project settings (or a later `vercel.json`) so it cannot drift.
- **Railway:** create the project and all services — PostgreSQL, Redis, and the worker — in Railway **US East (Virginia)**. Do not split the worker and databases across regions: `*.railway.internal` names resolve only inside the same Railway project/environment, and cross-region private traffic is not equivalent.
- Keep preview environments on the same region. If preview deployments point at a production database, use a separate database or don't connect previews to production data.
- Vercel functions and the Railway worker should sit in the same US East area so every database query avoids a cross-country round trip. Serverless functions are billed and limited by duration, so a per-query RTT increase matters under load.

Verify the region in both dashboards before the first deploy. If Vercel uses multiple function regions, every region would have its own pool to the single US East database; avoid multi-region functions for Phase 1–2.

## 2. Vercel → Railway PostgreSQL

### Which URL to use where

Railway exposes different variables depending on whether traffic starts inside or outside Railway:

- **Vercel / external tools:** use Railway's **public** connection URL (`DATABASE_PUBLIC_URL` in Railway) and append `sslmode=require`. The public endpoint goes through Railway's TCP proxy to the database.
- **Railway worker / Railway jobs:** use the **private** URL (`DATABASE_URL`, with host `postgres.railway.internal` or the actual service name plus `.railway.internal`). Private hostnames do not resolve from Vercel, CI, or your laptop.

The application expects its variable to be named `DATABASE_URL` in both environments. Set the value differently per environment:

```bash
# Vercel production/preview environment (example placeholders)
DATABASE_URL="postgresql://app_runtime:<url-encoded-password>@<public-host>.proxy.rlwy.net:<port>/<db>?sslmode=require"
DATABASE_POOL_MAX=3

# Railway worker environment (private networking)
DATABASE_URL="postgresql://app_runtime:<url-encoded-password>@postgres.railway.internal:5432/<db>?sslmode=require"
DATABASE_POOL_MAX=10
```

Notes:

- URL-encode special characters in the password. `@`, `:`, `/`, `#`, and `%` break URL parsing if left raw.
- Append `sslmode=require` if Railway's generated public URL does not already include it. Without it, `pg` may negotiate no TLS.
- Before the first migration, verify TLS from a trusted machine:

```bash
psql "postgresql://app_runtime:<password>@<public-host>.proxy.rlwy.net:<port>/<db>?sslmode=require" \
  -c "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid();"
```

The result must be `t` (true).

### TLS caveats and verification level

- `sslmode=require` encrypts the connection and rejects plaintext, but with a self-signed certificate it **does not validate the server certificate chain or hostname**. That protects against passive eavesdropping on the network path; it is weaker than certificate-verified TLS against an active man-in-the-middle.
- If Railway (or your database provider) gives you a CA certificate for the public endpoint, prefer `sslmode=verify-full` with `sslrootcert=<path-to-ca>` (or the equivalent `pg` TLS options) so the server identity is verified. Keep the CA certificate in a read-only secret file or bundle it through your deployment configuration.
- Never use `sslmode=disable`, `allow`, or `prefer` for internet-facing production connections. Do not set `rejectUnauthorized: false` manually to "make TLS work."
- `pg` 8.23.1 is the driver behind `@prisma/adapter-pg`; it reads TLS options from the connection string passed in `DATABASE_URL`. Keep the adapter configuration centralized in `src/lib/prisma-client.ts`.

### Credentials and least privilege

- Treat Railway's generated Postgres credentials as secrets. Store production values only in Vercel and Railway environment variables; never commit `.env`, paste them into logs, or expose them through `NEXT_PUBLIC_*`.
- Use a dedicated **runtime role** for the web app and worker (typically `SELECT/INSERT/UPDATE/DELETE` on application tables, no schema ownership, no superuser). Keep a separate migration role for `prisma migrate deploy`. If a two-role setup slows Phase 2, at minimum never use the database owner/superuser for routine requests in production.
- Scope Vercel variables per environment (Production, Preview, Development). Do not let Preview deployments reuse production credentials by default.
- Rotate credentials in Railway, update both Vercel and the worker, redeploy, and then revoke the old credential. A rotation is incomplete until every running deployment and connection pool has been replaced.
- Run migrations from CI or a one-off job using the migration role — never from multiple Vercel builds in parallel. `npm run build` only runs `prisma generate`; it must not run migrations.

### Connection limits and pooling

Each Node.js process owns its own `pg` pool. On Vercel, one function instance is one process; autoscaling creates more instances, each with its own pool. On Railway, every worker replica also owns its own pool.

```text
worst-case Postgres connections
  = (active Vercel function instances × DATABASE_POOL_MAX on Vercel)
  + (worker replicas × DATABASE_POOL_MAX on worker)
  + migration / admin sessions
```

Example budget:

| Consumer | Setting | Worst case |
| --- | --- | --- |
| Vercel functions | `DATABASE_POOL_MAX=3` | 20 concurrent instances × 3 = 60 |
| Railway worker | `DATABASE_POOL_MAX=10` | 1 replica × 10 = 10 |
| Migrations / `psql` | one-off | ~2 |
| **Total** | | **~72** |

Guidelines:

- Check Railway's actual Postgres connection cap for your plan and region before launch; do not assume the example is safe for your concurrency.
- Keep the Vercel pool small (`3` or less) because serverless concurrency multiplies it. The worker can use `10` because it is one long-lived process; scale it down per replica if you run more replicas.
- Keep `pg` idle timeout at 10s and connection timeout at 5s (the defaults in `src/lib/prisma-client.ts`) so abandoned serverless instances release connections quickly.
- Monitor `pg_stat_activity` / connection counts from Railway. If the plan's cap is reached, either reduce per-instance pool size, limit Vercel concurrency, or put **Railway PgBouncer** in front of Postgres for external clients.
- If PgBouncer is added: use its pooling public URL for Vercel runtime traffic, keep migrations on a direct (unpooled) connection, and retest transactions and prepared statements under transaction pooling. The worker can keep using private networking.
- A connection pool is per process, not global across Vercel. There is no shared pool to tune in one place; the environment variables plus concurrency limits are the control surface.

## 3. Redis: private-only worker access

### Why Vercel must not connect directly

Railway databases are private by default. Adding **Public Access** creates a TCP proxy and a `REDIS_PUBLIC_URL`. Important details about Railway's TCP proxy:

- It forwards raw TCP; it does **not terminate or add TLS itself**.
- Railway's standard Redis service speaks plain RESP, not TLS. Therefore `redis://...` through the public proxy transmits the Redis password and every queue command in plaintext over the internet.
- Putting `rediss://` in front of a non-TLS Redis endpoint does not magically encrypt it; the client TLS handshake will fail or the endpoint still needs TLS termination.
- Vercel functions cannot join Railway's private network, so there is no private Vercel → Redis route on Hobby.

Therefore:

- **Do not enable Public Access / a TCP proxy on the production Redis service.**
- **Do not put `REDIS_URL` or `REDIS_PASSWORD` in Vercel environment variables.**
- Do not expose Redis through a public domain, domain-based HTTP proxy, or unauthenticated tunnel.

If you later move to a Redis provider that offers genuine TLS on a public endpoint (or configure Redis/stunnel TLS yourself), direct access becomes possible with `rediss://`, CA/hostname validation, and a small bounded ioredis pool. That is a deliberate architecture change and must be re-reviewed; it is not the current plan.

### Worker → Redis over Railway private networking

Run the worker and Redis in the same Railway project and environment. Set only on the worker:

```bash
REDIS_URL="redis://default:<redis-password>@<redis-service>.railway.internal:6379"
```

- `<redis-service>` is the Redis service's Railway name; the private DNS suffix is `.railway.internal`, resolvable only inside the same project/environment.
- Keep the password strong and stored as a Railway variable. Redis password authentication is not a substitute for network isolation; use both.
- The private network avoids public internet exposure. Railway's default Redis container still speaks plain RESP; if your threat model requires application-layer TLS *inside* the private network, terminate TLS with stunnel/a TLS-enabled Redis configuration and use `rediss://` with verification. Do not silently turn off certificate checks.
- `createRedisConnection()` in `src/lib/redis.ts` sets `maxRetriesPerRequest: null`, which BullMQ requires for blocking commands. TLS-enabled URLs can be passed as `rediss://` without code changes.

### Required Redis configuration for queue durability

BullMQ treats Redis as its scheduling store; evicting keys loses scheduled jobs and locks. Production Redis must have:

| Setting | Required value | Why |
| --- | --- | --- |
| `maxmemory-policy` | `noeviction` | If memory fills, Redis must reject writes with an error rather than silently evict queue keys. |
| `appendonly` | `yes` | AOF persistence restores BullMQ state after Redis restarts. |
| `appendfsync` | `everysec` | Bounded durability with acceptable latency; `always` is stronger but slower. |
| `requirepass` | strong random password | Defense in depth inside the private network. |
| Persistence volume | mounted and monitored | Container restarts must retain AOF data. |
| Public TCP proxy | disabled | No internet exposure of plaintext Redis. |

The local `docker-compose.yml` enforces these settings for Redis `8.10.5`. Railway's stock Redis template may not ship with `noeviction` and AOF enabled; **verify and configure the production service explicitly** (custom start command/config or a service definition that sets them). Add a worker startup assertion that fails readiness if `CONFIG GET maxmemory-policy` is not `noeviction` or `appendonly` is not `yes`.

Also ensure enough memory headroom for the queue and alert before `noeviction` starts rejecting writes. `noeviction` failures are safe for correctness (the database remains the source of truth and the sweeper retries), but they stop new scheduling until memory is freed or the instance is resized.

## 4. Authenticated enqueue bridge (Vercel → worker)

Because PostgreSQL is committed first, the web app only needs a fast, best-effort way to wake the worker's queue. That is the enqueue bridge, to be implemented in a later phase on the Railway worker's public HTTPS domain.

**Request shape (planned):**

```http
POST https://<worker-public-domain>/internal/enqueue
Authorization: Bearer <INTERNAL_ENQUEUE_SECRET>
Content-Type: application/json

{ "deliveryId": "<uuid>", "runNumber": 1 }
```

**Required properties:**

1. **TLS only:** Railway supplies HTTPS for the worker domain. The bridge must reject plain HTTP and be reachable only through the worker's public HTTPS domain. Health checks can live on a separate path/port (`WORKER_HEALTH_PORT`).
2. **Shared secret:** `INTERNAL_ENQUEUE_SECRET` is at least 32 characters of high-entropy random data (e.g. `openssl rand -hex 32`), stored in both Vercel and Railway env. Compare it in constant time; reject missing/invalid headers with `401`. Do not log the header. Rotate both sides together. If zero-downtime rotation is needed, support a two-secret overlap window later.
3. **Narrow capability:** the request contains only delivery identifiers. The worker loads the row from PostgreSQL, confirms it is `PENDING`, its endpoint is `ACTIVE`, the event owner is not demo, and `runNumber` matches, then enqueues using `enqueueDeliveryJob` / `buildDeliveryJobId`. It never accepts an arbitrary Redis command, payload, URL, job data, or job ID from the caller.
4. **Idempotency:** deterministic job IDs make repeated bridge calls safe. BullMQ ignores an existing waiting/delayed/active job with the same ID. Repeated calls cannot create duplicate concurrent work for the same run.
5. **Bounded work:** enforce a small request body limit, a short timeout, and rate limiting per credential/route. Do not hold a database transaction open while calling Redis.
6. **Failure is non-fatal:** Vercel calls the bridge with a short timeout (for example 1–2s) after the database commit. Any network, timeout, 5xx, or auth error is logged without failing the HTTP 202 response. The worker's periodic sweeper repairs overdue rows (30s interval, 60s grace), so recovery is bounded without requiring a synchronous queue round trip.
7. **Network controls:** on Hobby, Vercel outbound IPs are not static, so an IP allowlist is not a reliable primary control. The bearer secret + TLS + narrow API + rate limits are the controls. Use a Vercel production deployment only; never expose the bridge secret in client bundles.

**Operational check:** from Vercel's server-side runtime, only the worker HTTPS hostname is contacted, never `*.railway.internal` and never Redis. From the Railway worker, Redis is contacted only via the private hostname.

## 5. Worker process requirements

The worker will be a separate long-running Railway service built from the same repository, not a Vercel function:

- Use the same Railway project/environment and US East region as PostgreSQL and Redis.
- Startup must validate configuration with `parseEnv`, test PostgreSQL connectivity, ping Redis, and assert `maxmemory-policy=noeviction` + AOF before reporting ready on `WORKER_HEALTH_PORT`.
- The process owns the BullMQ `Worker`, the enqueue bridge, the periodic sweeper runner with Redis leader lock, and later the SSRF-safe delivery loop, retries, DLQ, and signing.
- Handle `SIGTERM`/`SIGINT` gracefully: stop accepting new jobs, finish or safely release active jobs, close BullMQ worker/queue, close Redis connections, and disconnect Prisma so Railway can roll deployments without leaving stale locks.
- If you run multiple worker replicas, BullMQ shares consumption, but each replica multiplies PostgreSQL pool usage. The sweeper leader lock ensures only one replica sweeps at a time; the enqueue bridge can run behind Railway's load balancing.
- Keep connection lifetimes long. The worker does not need serverless-friendly connection churn; it should keep its pool warm and bounded.

## 6. Environment matrix

| Variable | Vercel web | Railway worker | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | `production` | `production` | Production uses `https://` for `APP_URL`. |
| `APP_URL` | `https://<your-domain>` | `https://<your-domain>` | Required to be HTTPS in production. |
| `DATABASE_URL` | Railway **public** URL + `sslmode=require` | Railway **private** `postgres.railway.internal` URL | Never use private hostname on Vercel. |
| `DATABASE_POOL_MAX` | `3` | `10` per replica | Size against actual plan connection cap. |
| `REDIS_URL` | **not set** | Private `redis://...@<service>.railway.internal:6379` | Never expose to Vercel. |
| `INTERNAL_ENQUEUE_SECRET` | set (32+ chars) | set (same value) | Bearer auth for the enqueue bridge. |
| `BETTER_AUTH_SECRET` | set | not needed | Phase 2 auth. |
| `ENCRYPTION_KEY` | set | set | Base64 32 bytes; both sides must decrypt signing secrets. |
| `DELIVERY_*`, `SWEEPER_*`, `WORKER_*` | defaults | explicit production values | Worker owns sweep/retry/concurrency. |
| `AWS_REGION`, `S3_BUCKET` | only if web signs uploads later | set | Keep bucket private. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | avoid if not needed | set least-privilege keys or use an available role | Do not put AWS keys in client-exposed env. |
| `GOOGLE_*`, `GITHUB_*` OAuth | set | not needed | Phase 2. |

## 7. Deployment checklist

### Railway

1. Create a Railway project in **US East**; add PostgreSQL 18 and Redis 8.10.5 in the same project/environment.
2. Do **not** add Public Access / TCP proxy to Redis.
3. Configure Redis with a strong password, AOF (`appendonly yes`, `appendfsync everysec`), `maxmemory-policy noeviction`, and a persistent volume. Verify with a Railway shell/job inside the project.
4. Create the runtime migration role and app role per Section 2. Run `prisma migrate deploy` once per release using the public TLS URL from CI/one-off job. Seed the read-only demo tenant only if desired (`npm run db:seed`).
5. Deploy the worker with private `DATABASE_URL` and `REDIS_URL`, `DATABASE_POOL_MAX=10`, production retry/sweeper settings, `INTERNAL_ENQUEUE_SECRET`, `ENCRYPTION_KEY`, and S3 variables once that phase exists.
6. Confirm worker readiness: DB query works, Redis ping works, `noeviction`/AOF assertions pass, health port responds, and logs never print secrets or full URLs.

### Vercel

1. Set the project's function region to **`iad1`**.
2. Set `DATABASE_URL` to Railway's **public** Postgres URL with `sslmode=require`; set `DATABASE_POOL_MAX=3`.
3. Set `APP_URL` to the production HTTPS URL, `NODE_ENV=production`, `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, and `INTERNAL_ENQUEUE_SECRET`.
4. Do **not** set `REDIS_URL` or Redis credentials in Vercel.
5. Configure the worker's public HTTPS bridge URL (later phase) and keep the bridge call timeout short and failure-tolerant.
6. Deploy; verify a server-side database query succeeds with TLS (`pg_stat_ssl.ssl = t`), the bridge request succeeds with the bearer secret, and an induced bridge failure still leaves the delivery recoverable by the sweeper.
7. Confirm preview deployments cannot reach production data unless explicitly intended.

### Post-deploy smoke checks

- [ ] Vercel function region shows `iad1`; Railway services show US East.
- [ ] Vercel → Postgres connection reports TLS enabled; no plaintext connection succeeds.
- [ ] Redis has no public domain or TCP proxy; worker connects over `.railway.internal`.
- [ ] Redis returns `maxmemory-policy = noeviction` and `appendonly = yes`.
- [ ] Worker starts cleanly and passes readiness assertions.
- [ ] `POST /api/events` commits rows and enqueues via the bridge; breaking the bridge still returns `202` and the sweeper repairs the job within the configured interval + grace.
- [ ] Rotating a database or Redis password is possible without committing secrets or leaking them in logs.

## 8. Residual risks and review triggers

- **Public Postgres endpoint:** required for Vercel → Railway on Hobby because Vercel cannot use Railway private networking. It is internet-exposed and must use TLS, strong credentials, least-privilege roles, and credential rotation. Revisit if you move to a private connectivity option or a TLS-verified provider endpoint.
- **TLS identity with `sslmode=require`:** encryption without certificate validation does not authenticate the server against an active attacker. Upgrade to `verify-full` + CA when the provider supports it and the threat model requires it.
- **Single-node Redis:** AOF improves durability but is not a backup strategy or high availability. Schedule backups, monitor disk/memory, test restore, and plan for Railway Redis HA or a managed TLS Redis provider if availability requirements grow.
- **Redis full under `noeviction`:** writes fail rather than lose data. Correctness is preserved by PostgreSQL + sweeper, but scheduling latency increases until capacity is restored. Alert on memory usage.
- **Bridge bearer secret:** single-factor auth on a public HTTPS endpoint. Use a long random value, rate limiting, constant-time comparison, no sensitive data in logs, and rotation. Do not expand the bridge into an admin API.
- **Serverless connection bursts:** an unexpected Vercel traffic spike can exhaust Postgres connections even with pool size 3. Monitor connection counts; use PgBouncer or concurrency controls before raising pool sizes.
- **S3:** keep the bucket private with Block Public Access and least-privilege worker credentials. Never use public-read objects for payloads or DLQ archives, even if a customer asks for a download link (use short-lived presigned URLs later).

## References

- Railway Redis: <https://docs.railway.com/databases/redis>
- Railway TCP Proxy: <https://docs.railway.com/networking/tcp-proxy>
- Railway Private Networking: <https://docs.railway.com/networking/private-networking>
- Railway Connection Pooling / PgBouncer: <https://docs.railway.com/guides/connection-pooling-pgbouncer>
- Vercel function regions: <https://vercel.com/docs/functions/configuring-functions/region>
