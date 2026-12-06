# Reliable Webhook Processor

A small service that receives webhook events and processes them with background
workers. It stays correct when webhooks are delivered several times, processing
fails, or a worker crashes mid-event.

Stack: TypeScript everywhere, NestJS (API and workers), Next.js (operations page),
PostgreSQL.

## Running it

```bash
docker compose up --build
```

| Service | Address |
|---|---|
| API | http://localhost:3001 |
| Operations page | http://localhost:3000 |
| PostgreSQL | localhost:5433 (5433 because 5432 was already used on my machine) |

This starts the database, the API, the Next.js page and two workers
(`worker-1`, `worker-2`), each in its own container. Migrations run automatically on startup.

`docker-compose.yml` uses short demo settings so scenarios finish quickly
(`LEASE_SECONDS=10`, `BACKOFF_BASE_SECONDS=1`, `BACKOFF_MAX_SECONDS=5`, `MAX_ATTEMPTS=5`).
Production values would be longer.

### API

| Endpoint | Purpose |
|---|---|
| `POST /webhooks` | Accepts an event. Returns 202 for new and duplicate deliveries |
| `GET /events` | Latest 200 events with state and attempt count |
| `GET /events/:eventId` | One event with its full attempt history |
| `POST /events/:eventId/retry` | Manually retry a permanently failed event |

Example:

```bash
curl -X POST http://localhost:3001/webhooks -H "Content-Type: application/json" \
  -d '{"eventId":"evt_123","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42","simulate":"fail_then_succeed:2"}}'
```

`simulate` values: `ok` (default), `fail_then_succeed:N`, `always_fail`, `slow:N`.

## Demo scenarios

Run them one at a time, with the queue empty, so workers are free:

```bash
./scripts/demo.sh duplicate   # 20 simultaneous deliveries of one eventId
./scripts/demo.sh flaky       # fails twice, then succeeds
./scripts/demo.sh dead        # always fails, retries stop at the limit
./scripts/demo.sh parallel    # 4 slow events, two workers run two at once
./scripts/demo.sh crash       # docker kill on the worker holding a slow event
./scripts/demo.sh burst       # 500 events at once
```

| Scenario | What you should see |
|---|---|
| duplicate | 1 row in `events`, 1 row in `processed_orders` |
| flaky | attempts 1 and 2 `failed`, attempt 3 `succeeded`, 1 processed row |
| dead | status `failed`, `attempt_count` 5, 0 processed rows, no further attempts |
| parallel | two events `processing` at the same time on different workers |
| crash | attempt 1 `abandoned`, attempt 2 `succeeded` on the other worker, 1 processed row |
| burst | 500 accepted in a few seconds, all 500 `succeeded`, 500 distinct rows in `processed_orders` |

Manual retry: `curl -X POST http://localhost:3001/events/<eventId>/retry`
(or the Retry button on the operations page).

## Tests

```bash
docker compose exec postgres psql -U postgres -c "CREATE DATABASE webhooks_test;"
cd backend
npm run test:reliability
```

The tests run against a real PostgreSQL (the `webhooks_test` database, separate from the one the
workers use). `docker compose down -v` deletes that database, so create it again afterwards.

They cover:
- 20 simultaneous deliveries of one `eventId` give one event and one `processed_orders` row
- a repeat `eventId` with a different payload keeps the first payload
- two workers racing for one event: only one claims it
- an event with a valid lease is not handed out
- crash recovery: lease expires, another worker finishes it, a late write from the
  first worker is rejected, and there is still one `processed_orders` row
- the retry limit: after the last allowed attempt the event is `failed` and is not claimed again

## Architecture

```
sender --> POST /webhooks --> events table <-- workers (worker-1, worker-2)
                                  |                   |
                                  |                   +--> processed_orders (business action)
                                  +-- event_attempts (history)
```

1. **Ingestion.** `POST /webhooks` runs `INSERT ... ON CONFLICT (event_id) DO NOTHING` and
   responds 202 either way. The event is committed before the response. A duplicate `eventId`
   never overwrites the stored payload.
2. **Claiming.** Each worker polls (every 500 ms when idle) and claims one event with a single
   `UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1)`. The claim sets
   `status = 'processing'`, `locked_by`, `lease_expires_at`, and increments `attempt_count`.
   It also writes an `event_attempts` row. An event is claimable when it is `pending` and
   `next_run_at` has passed, or `processing` with an expired lease.
3. **Heartbeat.** While a worker is busy, it extends its lease every `LEASE_SECONDS / 3`.
   A slow event is therefore not taken by another worker while its worker is alive.
4. **Success.** One transaction updates the event to `succeeded` (fenced, see below), inserts
   into `processed_orders`, and closes the attempt record.
5. **Failure.** The event returns to `pending` with `next_run_at = now + backoff`
   (exponential with jitter, capped), or becomes `failed` if `attempt_count >= attempt_limit`.
6. **Crash recovery.** If a worker dies, its lease expires. Any worker's claim query then
   picks the event up. Each worker also runs a cleanup step that marks the dead worker's open
   attempt as `abandoned`, and marks the event `failed` if that was the last allowed attempt.
7. **Manual retry.** Raises `attempt_limit` to `attempt_count + MAX_ATTEMPTS` and sets the event
   back to `pending`. The count is not reset, so attempt numbers keep increasing.

Tables:
- `events`: one row per `eventId` (unique), payload, status, attempt count and limit,
  `next_run_at`, `locked_by`, `lease_expires_at`, `last_error`
- `processed_orders (order_id, event_id UNIQUE, processed_at)`: the record of real work
- `event_attempts`: event, attempt number, worker, start, finish, result, error

## Libraries

- **NestJS, Next.js, PostgreSQL, TypeScript:** fixed by the brief.
- **`pg` (plain SQL, no ORM):** the claim and completion queries are the core of the system, and
  I wanted to see and control exactly what runs. An ORM would hide the locking behaviour.
- **PostgreSQL as the queue (no Redis):** the claim, the business write and the completion can
  share one transaction, and there is one less service to run. The cost is polling and lower
  throughput than a dedicated queue.
- **`class-validator` / `class-transformer`:** request validation for `POST /webhooks`.
- **Jest:** tests, run against a real database, because mocking the database would prove nothing
  about concurrency.

## Correctness guarantees

- **One `processed_orders` row per event.** `event_id` is unique in that table, the row is written
  in the same transaction as the `succeeded` update, and the insert uses `ON CONFLICT DO NOTHING`.
- **Duplicates, including simultaneous ones.** The unique index decides the winner. There is no
  read-then-write check that two requests could both pass.
- **Two workers never process the same event at once.** `FOR UPDATE SKIP LOCKED` plus a lease.
- **Crash at any point.** Before the transaction commits, nothing is written and the event is
  reclaimed after its lease expires. After the commit, the event is already `succeeded`. There is
  no state in which the row exists but the event is not marked done.
- **A stale worker cannot overwrite the new owner.** Completion updates are fenced with
  `WHERE locked_by = me AND attempt_count = n`. A worker that lost its claim writes nothing.
- **Slow events longer than the lease.** The heartbeat keeps the lease alive.
- **Retries stop.** At the attempt limit the event is `failed` and is never claimed again until
  a manual retry. `fail_then_succeed:N` with N above the cap ends as `failed`, which is the
  contract holding for an awkward value.
- **Timing uses the database clock** (`now()`), so workers' clocks cannot disagree.

## Known limitations

- **A worker that freezes longer than the lease** (a long pause, or a network partition to the
  database) can lose its event to another worker while it is still executing. Its final write is
  rejected by the fencing check, so `processed_orders` stays correct. But any side effect that is
  not part of the database transaction (an email, a call to an external API) could run twice.
  Today the only side effect is a row in the same database, so this does not produce duplicates.
- **A worker does not find out it lost its lease until it tries to finish.** The heartbeat logs
  that the lease was lost but does not stop the running work.
- **If the database is unreachable for longer than the lease**, heartbeats fail and the event may
  be reclaimed after the database returns.
- **Workers do not shut down gracefully.** On `docker stop` or SIGTERM, an in-flight event waits
  for its lease to expire (up to `LEASE_SECONDS`) before another worker takes it.
- **`attempt_count` can exceed `attempt_limit` by one in a rare race.** If a worker dies on the
  last attempt and another worker's claim runs just before the cleanup step, the event is claimed
  once more. It still ends in a terminal state and never writes two `processed_orders` rows.
- **Polling:** up to 500 ms of pickup latency, and idle workers query the database continuously.
  Each loop also runs the cleanup query, which is extra load at high worker counts.
- **A duplicate `eventId` with a different payload is silently ignored.** The response is the
  same 202, with `duplicate: true`, and does not say the payload differed.
- **`simulate` parsing:** unrecognised or malformed values (for example `banana`, `slow:-3`) are
  treated as `ok`. `slow:N` is capped at `MAX_SLOW_SECONDS` (600), so a longer request sleeps 600 s.
- **`GET /events` returns the latest 200 events only.** No pagination, filters or search.
- **No authentication or webhook signature verification.**
- **Dockerfiles use `npm install --legacy-peer-deps` instead of `npm ci`,** because the lock files
  generated on my Mac did not match the container's. Builds are therefore not fully reproducible.
- **Test coverage is focused on the queue functions.** The worker loop, the HTTP layer and the
  operations page are checked by the demo scripts, not by automated tests.
- **Burst throughput** is limited by two workers each doing one event at a time. All 500 events
  still reach a terminal state, but not instantly.

## Decisions

Where the brief left things open:

- **Postgres-backed workers instead of Redis.** See Libraries. One transaction covers dedupe,
  claim and business write.
- **Malformed webhooks get 400** (missing `eventId`, `type`, or `data.orderId`). Everything valid,
  new or duplicate, gets 202.
- **`attempt_limit` is a ceiling on `attempt_count`.** Manual retry raises the ceiling by
  `MAX_ATTEMPTS`, so the budget is fresh while attempt numbers keep increasing.
- **The limit is stored per event at ingestion** from `MAX_ATTEMPTS`, so changing the setting
  later does not alter events already queued.
- **Backoff** is `base * 2^(attempt-1)`, capped, with 50 to 100 percent jitter, so retries from
  many failing events do not all fire at once.
- **Unknown `simulate` values mean `ok`,** because a bad value should not crash a worker or
  silently fail the event. The rule is documented here.
- **A worker that dies on the last allowed attempt leaves the event `failed`** instead of being
  given one more attempt.
- **Heartbeat interval is a third of the lease,** so one missed beat does not lose the lease.
- **Short lease and backoff in `docker-compose.yml`** so reviewers can see crash recovery and
  retries in seconds rather than minutes.

## What I would do next

1. **Graceful shutdown on SIGTERM.** Finish or release the current event so a deploy does not
   leave events waiting for a lease to expire. This is first because it is the most common
   real-world cause of the crash-recovery path.
2. **Idempotency keys for external side effects.** This removes the main remaining risk, a
   non-transactional action running twice after a lease is lost. Needed before any real
   integration with an external service.
3. **Stop work when the lease is lost.** Abort the running task on a failed heartbeat instead
   of finishing and being rejected.
4. **`LISTEN/NOTIFY` to wake workers** instead of polling, which cuts latency and idle load.
5. **Worker-loop and API tests,** including a test that kills a real worker process.
6. **Fix the lock files and go back to `npm ci`** for reproducible builds.
7. **Pagination and filters on the operations page,** and webhook signature verification.
