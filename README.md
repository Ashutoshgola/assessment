# Reliable Webhook Processor

Receives webhook events and processes them with background workers. It stays correct when
events are delivered several times, processing fails, or a worker crashes.
Stack: TypeScript, NestJS (API + workers), Next.js (operations page), PostgreSQL.

## Run it

```bash
docker compose up --build
```

- API: http://localhost:3001
- Operations page: http://localhost:3000
- Postgres: localhost:5433 (5432 was already in use on my machine)

Starts the database, API, web page and two workers (`worker-1`, `worker-2`) as separate
containers. Migrations run on startup. The compose file uses short demo values
(`LEASE_SECONDS=10`, 1-5 s backoff, `MAX_ATTEMPTS=5`) so scenarios finish in seconds.

Endpoints: `POST /webhooks`, `GET /events`, `GET /events/:eventId`, `POST /events/:eventId/retry`.

## Demo scenarios

Run one at a time, with the queue empty:

```bash
./scripts/demo.sh duplicate   # 20 simultaneous deliveries -> 1 processed_orders row
./scripts/demo.sh flaky       # fails twice, then succeeds
./scripts/demo.sh dead        # always fails, stops at the attempt limit
./scripts/demo.sh parallel    # slow events run on both workers at once
./scripts/demo.sh crash       # docker kill on the worker holding a slow event
./scripts/demo.sh burst       # 500 events, all reach a terminal state
```

## Tests

```bash
docker compose exec postgres psql -U postgres -c "CREATE DATABASE webhooks_test;"
cd backend && npm run test:reliability
```

Run against a real Postgres (not a mock). They cover simultaneous duplicate deliveries,
two workers racing for one event, crash recovery after a lease expires (including a late write
from the old worker being rejected), and the retry limit. `docker compose down -v` deletes the
test database, so create it again.

## Architecture

1. `POST /webhooks` does `INSERT ... ON CONFLICT (event_id) DO NOTHING` and returns 202 for new
   and duplicate events. The first payload is kept.
2. Workers poll and claim one event with `UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED
   LIMIT 1)`, which sets `locked_by`, a lease expiry, and increments `attempt_count`.
   Claimable: `pending` and due, or `processing` with an expired lease.
3. While working, a worker extends its lease every `LEASE_SECONDS / 3` (heartbeat).
4. Success: one transaction marks the event `succeeded` and inserts into `processed_orders`.
5. Failure: back to `pending` with exponential backoff and jitter, or `failed` once
   `attempt_count >= attempt_limit`.
6. Crash: the lease expires and another worker claims the event. A cleanup step marks the dead
   worker's attempt `abandoned`.
7. Manual retry raises `attempt_limit` by `MAX_ATTEMPTS`; attempt numbers never reset.

Tables: `events`, `processed_orders` (unique `event_id`), `event_attempts`.

## Libraries

- `pg` with plain SQL: the claim query is the heart of the system, so I wanted to see exactly
  what runs instead of hiding it behind an ORM.
- PostgreSQL as the queue, no Redis: the claim, business write and completion can share one
  transaction, and there is one less service. Trade-off: polling and lower throughput.
- `class-validator`: request validation. Jest: tests against a real database.

## Correctness guarantees

- **One `processed_orders` row per event:** unique `event_id`, written in the same transaction
  as the `succeeded` update, with `ON CONFLICT DO NOTHING`.
- **Simultaneous duplicates:** the unique index decides the winner, not a read-then-write check.
- **No two workers on one event:** `SKIP LOCKED` plus a lease.
- **Crash at any point:** before commit nothing is written and the event is reclaimed; after
  commit it is already `succeeded`.
- **Stale workers can't overwrite results:** completion is fenced by `locked_by` and `attempt_count`.
- **Slow events:** the heartbeat keeps the lease, so `slow:N` longer than the lease isn't stolen.

## Known limitations

- A worker frozen for longer than the lease can lose its event while still running. Its final write
  is rejected, so the data is correct, but a non-transactional side effect (an email, an external
  API call) could run twice. Today the only side effect is a row in the same database.
- A worker only learns it lost its lease when it tries to finish; the work is not aborted.
- No graceful shutdown: after `docker stop`, an in-flight event waits for its lease to expire.
- `attempt_count` can exceed `attempt_limit` by one if another worker claims an expired event
  on its last attempt before the cleanup step runs. It still ends in a terminal state with one row.
- Unknown `simulate` values (e.g. `banana`) are treated as `ok`; `slow:N` is capped at 600 s.
- A repeated `eventId` with a different payload is silently ignored (202, `duplicate: true`).
- `GET /events` returns the latest 200 only. No auth or webhook signature checks.
- Dockerfiles use `npm install --legacy-peer-deps` instead of `npm ci` because my lock files
  did not match the container, so builds are not fully reproducible.
- The worker loop and the web page are checked by the demo scripts, not automated tests.

## Decisions

- Postgres-backed workers instead of Redis (see Libraries).
- 400 for malformed webhooks; 202 for every valid one, new or duplicate.
- `attempt_limit` is a ceiling on `attempt_count`, so manual retry gives a fresh budget without
  resetting attempt numbers.
- A worker that dies on the last allowed attempt leaves the event `failed`.
- All timing uses the database clock (`now()`), so worker clocks can't disagree.

## What I would do next

1. Graceful shutdown, so deploys don't leave events waiting for a lease.
2. Idempotency keys for external side effects, to close the double-run risk above.
3. Abort work when the lease is lost.
4. `LISTEN/NOTIFY` instead of polling.
5. Tests for the worker loop, and fix lock files to go back to `npm ci`.
