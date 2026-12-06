import {
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { pool } from '../db/pool';

const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS ?? 5);

@Controller('events')
export class EventsController {
  @Get()
  async list() {
    const { rows } = await pool.query(
      `SELECT event_id, type, status, attempt_count, attempt_limit,
              next_run_at, locked_by, last_error, created_at, updated_at
         FROM events
        ORDER BY id DESC
        LIMIT 200`,
    );
    return rows;
  }

  @Get(':eventId')
  async one(@Param('eventId') eventId: string) {
    const ev = await pool.query('SELECT * FROM events WHERE event_id = $1', [eventId]);
    if (ev.rowCount === 0) throw new NotFoundException('event not found');

    const attempts = await pool.query(
      `SELECT attempt_number, worker_id, started_at, finished_at, result, error
         FROM event_attempts
        WHERE event_id = $1
        ORDER BY attempt_number`,
      [eventId],
    );
    return { ...ev.rows[0], attempts: attempts.rows };
  }

  // Only a permanently failed event can be retried.
  // The count is not reset, the limit is raised, so attempt numbers keep growing.
  @Post(':eventId/retry')
  @HttpCode(202)
  async retry(@Param('eventId') eventId: string) {
    const res = await pool.query(
      `UPDATE events
          SET status = 'pending',
              attempt_limit = attempt_count + $2,
              next_run_at = now(),
              last_error = NULL,
              updated_at = now()
        WHERE event_id = $1 AND status = 'failed'
        RETURNING event_id, attempt_count, attempt_limit`,
      [eventId, MAX_ATTEMPTS],
    );

    if (res.rowCount === 0) {
      throw new NotFoundException('no failed event with that id');
    }
    return res.rows[0];
  }
}