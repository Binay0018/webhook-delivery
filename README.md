<div align="center">

# 📬 Webhook Delivery Service

### *Reliable, signed and observable webhook delivery*

[![CI](https://github.com/Binay0018/webhook-delivery/actions/workflows/ci.yml/badge.svg)](https://github.com/Binay0018/webhook-delivery/actions/workflows/ci.yml)
![Next.js](https://img.shields.io/badge/Next.js-000000?style=flat-square&logo=nextdotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=flat-square&logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-DC382D?style=flat-square&logo=redis&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=flat-square&logo=docker&logoColor=white)

Your application sends one event. This service delivers it to every subscribed endpoint, **signs it**, **retries** when receivers fail, and keeps what could not be delivered so you can **replay** it.

[Features](#-key-features) · [Architecture](#%EF%B8%8F-architecture) · [Setup](#-setup-instructions) · [Usage](#-usage) · [API](#-api-reference) · [Roadmap](#%EF%B8%8F-roadmap)

</div>

---

## 🎯 Overview

Sending an HTTP request is easy. Delivering it **reliably** is not: receivers go down, processes crash halfway, and a user-supplied URL can point inside your own network. This project is built around those failure cases.

| Layer | What it does |
|---|---|
| 📥 **Ingestion** | API-key authenticated event API with idempotency |
| 🔀 **Fan-out** | One delivery per subscribed endpoint, saved in one transaction |
| ✍️ **Signing** | HMAC-SHA256 over the message ID, timestamp and raw body |
| 🔁 **Recovery** | Backoff with jitter, dead-letter queue, replay and a sweeper |
| 🛡️ **Protection** | SSRF checks, tenant isolation and encrypted secrets |
| 📊 **Observability** | Attempt logs, success rate, p95 latency and queue depth |

---

## ✨ Key Features

### 🔑 Access and endpoints
- Google and GitHub sign-in; users see only their own data.
- API keys are shown once, stored as SHA-256 hashes and can be revoked.
- Endpoints subscribe to event types and can be disabled without losing pending deliveries.
- Signing secrets are encrypted with AES-256-GCM and rotate with a 24-hour overlap.

### 🚚 Delivery
- Only `2xx` counts as success. Redirects are never followed and requests time out after 5 seconds.
- The destination IP is checked and pinned at send time to block SSRF and DNS rebinding.
- Every attempt records its status, latency, error and a truncated response.

### 🔁 Retries

Up to 8 attempts with full jitter. Each wait is a random time up to the ceiling shown:

| After attempt | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
|---|---|---|---|---|---|---|---|
| Wait up to | 30s | 1m | 2m | 4m | 8m | 16m | 32m |

After the 8th failure the delivery is dead-lettered. Replay one or all of them from the dashboard.

### 📊 Dashboard and demo
- Filter deliveries and inspect each attempt.
- View success rate, p95 latency, queue depth and paused deliveries.
- A read-only `/demo` page shows seeded data without signing in.
- A built-in receiver verifies signatures and can fail on purpose.

---

## 🛠️ Tech Stack

| Area | Technology |
|---|---|
| Web | Next.js (App Router), React, TypeScript, Tailwind CSS |
| Data | PostgreSQL 18, Prisma 7 |
| Queue | Redis, BullMQ, separate worker process |
| Auth and validation | Better Auth, Zod |
| Testing | Jest, React Testing Library |
| Delivery | Docker, GitHub Actions, Vercel, Railway |

---

## 🏗️ Architecture

```
 Event sender (API key)              Dashboard user (OAuth)
          │                                    │
          └────────────────┬───────────────────┘
                           ▼
              ┌──────────────────────────┐
              │     Next.js web app      │
              └────────────┬─────────────┘
                           │ event + deliveries (one transaction)
                           ▼
              ┌──────────────────────────┐
              │        PostgreSQL        │  source of truth
              └────────────┬─────────────┘
                           ▲ outbox dispatch, sweeper, attempts
                           ▼
              ┌──────────────────────────┐      ┌─────────┐
              │          Worker          │◄────►│  Redis  │
              └────────────┬─────────────┘      └─────────┘
                           │ signed POST
                           ▼
                   Customer endpoint
```

**Life of an event**

```
① Receive    →  authenticate the key and validate the body
② Save       →  event + one delivery per matching endpoint
③ Dispatch   →  worker finds new rows (about every second) and queues them
④ Send       →  check the IP, sign the raw bytes, POST
⑤ Record     →  log the attempt
⑥ Recover    →  retry, dead-letter, replay
```

The web app never talks to Redis, so a Redis outage cannot lose an accepted event.

---

## 🚀 Setup Instructions

### Prerequisites
- Node.js 24
- Docker
- A GitHub or Google OAuth app

### Step 1: Clone and install

```bash
git clone https://github.com/Binay0018/webhook-delivery.git
cd webhook-delivery
npm ci
```

### Step 2: Configure

```bash
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
```

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection |
| `REDIS_URL` | Redis connection (worker only) |
| `APP_URL` | Public URL of the web app |
| `ENCRYPTION_KEY` | Encrypts signing secrets (`openssl rand -base64 32`) |
| `BETTER_AUTH_SECRET` | Signs sessions (`openssl rand -hex 32`) |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub sign-in |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in |
| `ALLOW_LOCALHOST_WEBHOOKS` | Set `true` to deliver to `localhost` in development |

OAuth callback URL: `http://localhost:3000/api/auth/callback/github` (or `/google`).

### Step 3: Start the database and Redis

```bash
npm run infra:up
npm run db:deploy
npm run db:seed
```

### Step 4: Run the app and worker

Use one terminal for each:

```bash
npm run dev           # http://localhost:3000
npm run worker:dev    # health check on port 3001
```

---

## 💡 Usage

1. Sign in, then create an **endpoint** and an **API key**.
2. Send an event.
3. Open **Deliveries** to follow each attempt.

```bash
curl -X POST http://localhost:3000/api/events \
  -H "Authorization: Bearer $API_KEY" \
  -H "Idempotency-Key: order-1001" \
  -H "Content-Type: application/json" \
  -d '{"type":"order.created","payload":{"id":"1001"}}'
```

<details>
<summary><b>PowerShell version</b></summary>

```powershell
$headers = @{ Authorization = "Bearer $env:API_KEY"; "Idempotency-Key" = "order-1001" }
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/events -Headers $headers `
  -ContentType "application/json" -Body '{"type":"order.created","payload":{"id":"1001"}}'
```

</details>

---

## 📡 API Reference

| Method and path | Purpose | Auth |
|---|---|---|
| `POST /api/events` | Send an event | API key |
| `GET`, `POST /api/api-keys` | List or create keys | Session |
| `POST /api/api-keys/:id/revoke` | Revoke a key | Session |
| `GET`, `POST /api/endpoints` | List or create endpoints | Session |
| `GET`, `PATCH /api/endpoints/:id` | View or update | Session |
| `POST /api/endpoints/:id/enable`, `/disable` | Pause or resume | Session |
| `POST /api/endpoints/:id/secrets/rotate` | Rotate the signing secret | Session |
| `GET /api/deliveries`, `/:id`, `/:id/attempts` | Inspect deliveries | Session |
| `GET /api/dead-letters` | List dead letters | Session |
| `POST /api/dead-letters/:id/replay`, `/replay-all` | Replay | Session |
| `GET /api/metrics` | Dashboard metrics | Session |
| `GET /api/health` | Health check | None |

`POST /api/events` returns `202` when accepted, `401` for a bad key, `409` if an idempotency key is reused with a different body, `413` above 256 KiB and `422` for an invalid body or a missing `Idempotency-Key`.

---

## 🔐 Verify a webhook

Each request carries `X-Webhook-Id`, `X-Webhook-Timestamp` and `X-Webhook-Signature`. During secret rotation the signature header holds several comma-separated `v1=` values.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

// rawBody must be the unparsed request bytes (a Buffer).
export function verifyWebhook(headers, rawBody, secret) {
  const id = headers["x-webhook-id"];
  const timestamp = headers["x-webhook-timestamp"];
  if (!id || !/^\d+$/.test(timestamp ?? "")) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;

  const expected = Buffer.from(
    "v1=" + createHmac("sha256", secret).update(`${id}.${timestamp}.`).update(rawBody).digest("hex"),
  );

  return String(headers["x-webhook-signature"] ?? "")
    .split(",")
    .some((value) => {
      const given = Buffer.from(value.trim());
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
}
```

---

## ⚖️ Design decisions

| Decision | Why | Trade-off |
| --- | --- | --- |
| Transactional outbox | A crash or Redis outage after saving cannot lose an event | Up to about 1 s of extra latency |
| At-least-once delivery | Exactly-once cannot be guaranteed over HTTP | Receivers must deduplicate by `X-Webhook-Id` |
| Retry state in PostgreSQL | Attempt counts survive a Redis restart | More database writes |
| Full jitter backoff | Spreads retries so a recovering receiver is not flooded | Individual retry times are unpredictable |
| Hashed API keys, encrypted signing secrets | Keys only need comparison; secrets are needed again to sign | The encryption key must be kept safe |
| Disabling pauses deliveries | Pending work is never thrown away | A backlog can build up |

---

## 🧪 Testing

Tests need their own database. Create it once, and apply migrations to it after schema changes:

```bash
docker compose exec -T postgres createdb -U webhook webhook_delivery_test
DATABASE_URL=postgresql://webhook:webhook@localhost:5432/webhook_delivery_test npm run db:deploy
```

In PowerShell, set `$env:DATABASE_URL` first, run `npm run db:deploy`, then `Remove-Item Env:DATABASE_URL`.

```bash
npm test
npm run lint
npm run typecheck
npm run build
```

The suite has **159 tests in 26 suites** (as of 30 December 2026), running against real PostgreSQL and Redis. It includes an end-to-end test covering success, retry, dead-letter and replay.

---

## 📁 Folder Structure

```
webhook-delivery/
├── .github/workflows/     # CI and deployment
├── docs/                  # deployment guides
├── prisma/                # schema, migrations, seed
├── src/
│   ├── app/               # pages and API routes
│   ├── components/        # dashboard UI
│   ├── lib/               # auth, signing, events, metrics, security
│   └── worker/            # dispatcher, processor, sweeper, health
├── tests/                 # unit and integration tests
├── Dockerfile             # web image
├── Dockerfile.worker      # worker image
├── docker-compose.yml     # local PostgreSQL and Redis
└── docker-compose.prod.yml
```

---

## 🚢 Deployment

CI runs lint, type checks, tests, the production build and Docker image builds. When it passes on `main`, the deploy workflow migrates the database, deploys the web app to Vercel and the worker to Railway. See the [production deployment guide](docs/production-deployment.md).

<details>
<summary><b>🔧 Troubleshooting</b></summary>

| Problem | Fix |
|---|---|
| `ECONNREFUSED ... 5432` | Start Docker, then run `npm run infra:up` |
| Next.js starts on another port | Free port 3000, or update `APP_URL` and the OAuth callbacks |
| Deliveries stay pending | Check that the worker is running and the endpoint is enabled |
| `localhost` URL rejected | Set `ALLOW_LOCALHOST_WEBHOOKS=true` and restart |

</details>

---

## 🗺️ Roadmap

- [ ] S3 storage for large payloads and dead-letter archives
- [ ] Per-customer rate limiting
- [ ] Automatic disabling of endpoints that keep failing
- [ ] k6 load tests
- [ ] OpenAPI documentation

---

<div align="center">

**Built by [Binay Kumar Pal](https://github.com/Binay0018)**

</div>
