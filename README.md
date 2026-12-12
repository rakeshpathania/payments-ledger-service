# Payments Ledger Service

A double-entry payments ledger built with NestJS and PostgreSQL. It shows the patterns that keep money correct when requests are retried, run in parallel or fail halfway:

- **Double-entry bookkeeping** with integer minor units (no floats), enforced by the database itself
- **Idempotency keys** so a retried request never moves money twice
- **Transactional outbox** so an event is published if and only if its change committed
- **Signed webhooks** with leases, exponential backoff with jitter, dead-lettering and manual retry

![CI](https://github.com/rakeshpathania/payments-ledger-service/actions/workflows/ci.yml/badge.svg)

## Live demo

**Link coming soon.** Once it's deployed, the demo URL opens a page with copy-paste examples, and the public demo key is `demo-public-key-0001`.

It runs on free hosting, so it sleeps when idle and the first request can take up to a minute. To keep within one free instance, the demo runs the worker loops inside the API process (`RUN_WORKER_IN_API=true`).

## Quick start

```bash
docker compose up --build
```

This starts Postgres, runs the migrations, and starts the API on port 3000 and the background worker.

```bash
KEY=dev-key-0123456789

# Two accounts: the bank (an asset) and a customer wallet (a liability)
BANK=$(curl -s localhost:3000/accounts -H "x-api-key: $KEY" -H "idempotency-key: acct-bank" \
  -H 'content-type: application/json' -d '{"name":"Bank","type":"asset","currency":"USD"}' | jq -r .id)
WALLET=$(curl -s localhost:3000/accounts -H "x-api-key: $KEY" -H "idempotency-key: acct-alice" \
  -H 'content-type: application/json' -d '{"name":"Alice wallet","type":"liability","currency":"USD"}' | jq -r .id)

# Deposit $25.00: debit the bank, credit the wallet
DEPOSIT="{\"description\":\"Deposit\",\"entries\":[
  {\"accountId\":\"$BANK\",\"direction\":\"debit\",\"amount\":\"2500\"},
  {\"accountId\":\"$WALLET\",\"direction\":\"credit\",\"amount\":\"2500\"}]}"
curl -s localhost:3000/transactions -H "x-api-key: $KEY" -H "idempotency-key: dep-1" \
  -H 'content-type: application/json' -d "$DEPOSIT"

# Send it again: same response with Idempotent-Replayed: true, and no second deposit
curl -si localhost:3000/transactions -H "x-api-key: $KEY" -H "idempotency-key: dep-1" \
  -H 'content-type: application/json' -d "$DEPOSIT"

curl -s localhost:3000/ledger/integrity -H "x-api-key: $KEY"
```

## API

All endpoints except `/` and `/health` need an `x-api-key` header. Every write needs an `Idempotency-Key` header.

| Method | Path | What it does |
|---|---|---|
| POST | `/accounts` | Create an account (`asset`, `liability`, `equity`, `revenue`, `expense`) in one currency |
| GET | `/accounts/:id` | Account with its current balance |
| GET | `/accounts/:id/entries?limit=&before=` | Entries, newest first, cursor-paginated |
| POST | `/transactions` | Post a journal transaction with 2 to 100 lines |
| POST | `/transfers` | Move an amount between two accounts on the same side of the balance sheet |
| GET | `/transactions/:id` | A transaction with its entries |
| POST | `/transactions/:id/reverse` | Post the mirror image of a transaction (once) |
| GET | `/ledger/integrity` | Checks that every transaction balances and cached balances match the entries |
| POST | `/webhook-endpoints` | Register a URL for `transaction.posted`, `account.created` or `*`; returns the signing secret once |
| GET | `/webhook-endpoints` | List endpoints (without secrets) |
| DELETE | `/webhook-endpoints/:id` | Disable an endpoint |
| GET | `/webhook-deliveries?status=` | Delivery log: `pending`, `delivered` or `dead` |
| POST | `/webhook-deliveries/:id/retry` | Put a dead delivery back in the queue |
| GET | `/` | Demo page with copy-paste examples (no key needed) |
| GET | `/health` | Database check, outbox backlog and dead delivery count |

Amounts are strings of whole minor units (`"2500"` is $25.00), so values above 2^53 stay exact. Errors use standard status codes; an overdraft returns `422` with `"error": "insufficient_funds"`.

## How it works

### The ledger

Each transaction is a set of debit and credit lines. Asset and expense accounts grow with debits; liability, equity and revenue accounts grow with credits. Each account keeps a cached balance on its normal side, updated in the same database transaction as the entries.

The application checks the rules, and **Postgres enforces them again**, so a bug can't corrupt the books:

| Guarantee | How the database enforces it |
|---|---|
| Debits equal credits in each currency | A deferred constraint trigger checks every transaction at `COMMIT` |
| An entry's currency matches its account | Composite foreign key `(account_id, currency)` |
| History never changes | Triggers block `UPDATE`, `DELETE` and `TRUNCATE` on entries and transactions; corrections are reversals |
| A reversal happens once | `reverses_transaction_id` is `UNIQUE` |
| No overdraft | `CHECK (allow_negative OR balance >= 0)` on the cached balance |

Concurrent transfers from the same account are safe without explicit locks: the balance `UPDATE` takes a row lock, the `CHECK` rejects an overdraft atomically, and accounts are always updated in id order so two transactions can't deadlock. The e2e suite fires 20 parallel $1 transfers at a $10 wallet and checks that exactly 10 succeed.

### Idempotency keys

One database transaction per request:

1. `INSERT` the `(client, key)` row. If a request with the same key is still running, Postgres makes this insert wait for it, so two concurrent retries never both do the work.
2. If the key already exists, replay the stored status and body (with `Idempotent-Replayed: true`). The same key with a different request body gets `422`.
3. Otherwise do the work and store the response in the same transaction, so the ledger change and the stored response commit together.

Client errors (such as insufficient funds) are stored and replayed too: the work rolls back to a savepoint but the key keeps its answer. Server errors roll back everything, including the key, so the client can safely retry. Keys are scoped per API client and purged after `IDEMPOTENCY_TTL_HOURS`.

### Outbox and webhooks

Ledger writes insert an `outbox_events` row in the same transaction, so an event exists only if the change committed. The worker then:

1. **Relays** unpublished events into one `webhook_deliveries` row per subscribed endpoint (`FOR UPDATE SKIP LOCKED`, so several workers can run).
2. **Claims** due deliveries with a short lease (`locked_until`) and counts the attempt in the same statement. A worker that crashes mid-send loses only its lease.
3. **Sends** each one with a timeout and redirects disabled. Success marks it `delivered`; a failure schedules the next attempt with exponential backoff and jitter; after `WEBHOOK_MAX_ATTEMPTS` it becomes `dead` and waits for a manual retry.

Delivery is at least once, so receivers should dedupe on the `ledger-event-id` header.

Webhook URLs are checked against private and reserved address ranges when registered and again before every send, to stop requests to internal services (SSRF). Set `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` only for local development.

#### Verifying a webhook

Each request carries `ledger-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, signed with the endpoint's secret. Receivers should reject signatures older than a few minutes:

```ts
import { verifySignature } from './src/webhooks/signature';

app.post('/hooks', express.raw({ type: 'application/json' }), (req, res) => {
  const body = req.body.toString('utf8');
  if (!verifySignature(body, req.header('ledger-signature'), process.env.LEDGER_WEBHOOK_SECRET!)) {
    return res.sendStatus(400);
  }
  // handle JSON.parse(body), deduping on the ledger-event-id header
  res.sendStatus(200);
});
```

## Project layout

```
src/
  ledger/         accounts, posting, transfers, reversals, integrity check
  idempotency/    idempotency key handling
  outbox/         outbox writer and relay
  webhooks/       endpoints API, dispatcher, signatures, backoff, URL guard
  database/       pool, migration runner, SQL migrations
  main.ts         HTTP API
  worker.ts       background worker
test/
  unit/           money, canonical JSON, signatures, backoff, URL guard, config
  e2e/            full API and worker against a real Postgres
```

## Deploy your own demo

The repo includes a [Render Blueprint](render.yaml) for a free deployment: one web service on Render and a free Postgres database on [Neon](https://neon.com).

1. On Neon, create a project (region AWS US East to match the Blueprint). Copy its connection string with **connection pooling turned off**; the migration runner holds a session-level advisory lock, which a transaction pooler can't keep.
2. On Render, choose **New > Blueprint**, connect this repository and paste the Neon string as `DATABASE_URL` when asked.
3. Render builds the Dockerfile, runs the migrations and starts the API with the worker loops in the same process. `/health` shows the outbox backlog.

| Variable | Demo value | Why |
| --- | --- | --- |
| `RUN_WORKER_IN_API` | `true` | Free instances can't run a separate background worker. |
| `API_KEYS` | `demo:demo-public-key-0001` | One public client, shown on the demo page (`DEMO_API_KEY`). |
| `WEBHOOK_ALLOW_PRIVATE_TARGETS` | `false` | Visitors can register webhook URLs, so private addresses stay blocked. |

## Development

```bash
npm install
cp .env.example .env
docker compose up -d postgres
npm run migrate:dev
npm run dev          # API
npm run worker:dev   # worker, in another terminal
```

### Tests

```bash
npm test                 # unit tests
npm run test:e2e         # needs Postgres; creates and drops its own database
```

The e2e suite connects with `E2E_ADMIN_URL` (default `postgres://postgres:postgres@localhost:5432/postgres`) to create a `ledger_e2e` database. It covers idempotent replays and concurrent duplicate requests, concurrent transfers that never overdraw, reversals, the database-level guarantees above, and webhook delivery, retries, dead-lettering and leases against a local HTTP receiver.

CI runs typecheck, unit tests, e2e tests against a Postgres service container, and a Docker build.

## Configuration

See [.env.example](.env.example) for every setting with its default.

## License

MIT
