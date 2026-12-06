import { pool } from './db/pool';
import { runMigrations } from './db/migrate';
import { ingestEvent, IncomingEvent } from './webhooks/ingest';
import { claimEvent, completeFailure, completeSuccess } from './worker/queue';
import { WebhooksController } from './webhooks/webhooks.controller';

const controller = {
  receive: async (body: IncomingEvent) => ({
    duplicate: !(await ingestEvent(body, 5)),
  }),
};

function makeEvent(eventId: string, orderId = 'ORD-1') {
  return { eventId, type: 'order.created', data: { orderId } };
}

async function countRows(sql: string, params: unknown[] = []) {
  const res = await pool.query(sql, params);
  return Number(res.rows[0].count);
}

beforeAll(async () => {
  await runMigrations();
});

beforeEach(async () => {
  await pool.query('TRUNCATE event_attempts, processed_orders, events CASCADE');
});

afterAll(async () => {
  await pool.end();
});

describe('duplicate protection', () => {
  it('20 simultaneous deliveries create one event and one processed order', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => controller.receive(makeEvent('evt_dup'))),
    );

    // exactly one delivery was the "new" one
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(await countRows('SELECT count(*) FROM events')).toBe(1);

    const ev = await claimEvent('worker-a');
    expect(ev).not.toBeNull();
    await completeSuccess(ev!, 'worker-a');

    expect(await countRows('SELECT count(*) FROM processed_orders')).toBe(1);
  });

  it('keeps the first payload when the same eventId arrives with different data', async () => {
    await controller.receive(makeEvent('evt_same', 'ORD-FIRST'));
    await controller.receive(makeEvent('evt_same', 'ORD-SECOND'));

    const res = await pool.query(`SELECT payload->'data'->>'orderId' AS order_id FROM events`);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].order_id).toBe('ORD-FIRST');
  });
});

describe('claiming', () => {
  it('two workers racing for one event: only one gets it', async () => {
    await controller.receive(makeEvent('evt_race'));

    const [a, b] = await Promise.all([claimEvent('worker-a'), claimEvent('worker-b')]);

    const winners = [a, b].filter((x) => x !== null);
    expect(winners).toHaveLength(1);
  });

  it('does not hand out an event whose lease is still valid', async () => {
    await controller.receive(makeEvent('evt_busy'));
    await claimEvent('worker-a');

    expect(await claimEvent('worker-b')).toBeNull();
  });
});

describe('crash recovery', () => {
  it('reclaims an event after the lease expires and still writes one row', async () => {
    await controller.receive(makeEvent('evt_crash'));

    const first = await claimEvent('worker-a');
    // worker-a dies: its lease runs out
    await pool.query(
      `UPDATE events SET lease_expires_at = now() - interval '1 second' WHERE event_id = 'evt_crash'`,
    );

    const second = await claimEvent('worker-b');
    expect(second).not.toBeNull();
    expect(second!.attemptNumber).toBe(2);
    expect(await completeSuccess(second!, 'worker-b')).toBe(true);

    // worker-a wakes up late and tries to finish: it must be rejected
    expect(await completeSuccess(first!, 'worker-a')).toBe(false);

    expect(await countRows('SELECT count(*) FROM processed_orders')).toBe(1);
  });
});

describe('retries', () => {
  it('marks the event failed once the attempt limit is used up', async () => {
    await controller.receive(makeEvent('evt_retry'));
    await pool.query(`UPDATE events SET attempt_limit = 2 WHERE event_id = 'evt_retry'`);

    const first = await claimEvent('worker-a');
    expect(await completeFailure(first!, 'worker-a', 'boom')).toBe('retry');

    // skip the backoff wait
    await pool.query(`UPDATE events SET next_run_at = now() WHERE event_id = 'evt_retry'`);

    const second = await claimEvent('worker-a');
    expect(await completeFailure(second!, 'worker-a', 'boom')).toBe('failed');

    expect(await claimEvent('worker-a')).toBeNull();
    expect(await countRows('SELECT count(*) FROM processed_orders')).toBe(0);
  });
});