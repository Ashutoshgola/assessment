import { pool } from '../db/pool';

export interface ClaimedEvent {
  id: number;
  eventId: string;
  payload: any;
  attemptNumber: number;
  attemptId: number;
}

const LEASE_SECONDS = Number(process.env.LEASE_SECONDS ?? 30);

export async function claimEvent(workerId: string): Promise<ClaimedEvent | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // SKIP LOCKED: rows another worker is claiming right now are skipped, not waited for.
    // The OR branch also picks up events whose worker died (lease expired).
    const claimed = await client.query(
      `UPDATE events
          SET status = 'processing',
              locked_by = $1,
              lease_expires_at = now() + make_interval(secs => $2::double precision),
              attempt_count = attempt_count + 1,
              updated_at = now()
        WHERE id = (
          SELECT id FROM events
           WHERE (status = 'pending' AND next_run_at <= now())
              OR (status = 'processing' AND lease_expires_at < now())
           ORDER BY next_run_at, id
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id, event_id, payload, attempt_count`,
      [workerId, LEASE_SECONDS],
    );

    if (claimed.rowCount === 0) {
      await client.query('COMMIT');
      return null;
    }

    const row = claimed.rows[0];
    const attempt = await client.query(
      `INSERT INTO event_attempts (event_id, attempt_number, worker_id)
       VALUES ($1, $2, $3) RETURNING id`,
      [row.event_id, row.attempt_count, workerId],
    );

    await client.query('COMMIT');
    return {
      id: row.id,
      eventId: row.event_id,
      payload: row.payload,
      attemptNumber: row.attempt_count,
      attemptId: attempt.rows[0].id,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Business write and completion in ONE transaction.
// The WHERE on locked_by and attempt_count is "fencing": if this worker lost
// its claim (lease expired and someone else took over), the update matches
// nothing and we write nothing.
export async function completeSuccess(
  ev: ClaimedEvent,
  workerId: string,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const done = await client.query(
      `UPDATE events
          SET status = 'succeeded', locked_by = NULL, lease_expires_at = NULL,
              last_error = NULL, updated_at = now()
        WHERE id = $1 AND status = 'processing'
          AND locked_by = $2 AND attempt_count = $3`,
      [ev.id, workerId, ev.attemptNumber],
    );

    if (done.rowCount === 0) {
      await client.query('ROLLBACK');
      return false;
    }

    // ON CONFLICT is the second safety net: even if something replays this
    // step, the unique event_id means there can never be two rows.
    await client.query(
      `INSERT INTO processed_orders (order_id, event_id)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING`,
      [ev.payload.data.orderId, ev.eventId],
    );

    await client.query(
      `UPDATE event_attempts
          SET finished_at = now(), result = 'succeeded'
        WHERE id = $1`,
      [ev.attemptId],
    );

    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}