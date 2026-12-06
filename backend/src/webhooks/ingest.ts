import { pool } from '../db/pool';

export interface IncomingEvent {
  eventId: string;
  type: string;
  data: Record<string, unknown>;
}

// Returns true if the event was new, false if it was a duplicate.
// The unique index on event_id decides, so parallel calls are safe.
export async function ingestEvent(
  body: IncomingEvent,
  attemptLimit: number,
): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO events (event_id, type, payload, attempt_limit)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id) DO NOTHING`,
    [body.eventId, body.type, JSON.stringify(body), attemptLimit],
  );
  return result.rowCount === 1;
}