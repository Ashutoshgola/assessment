import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
} from '@nestjs/common';
import { pool } from '../db/pool';
import { WebhookDto } from './webhook.dto';

const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS ?? 5);

@Controller('webhooks')
export class WebhooksController {
  @Post()
  @HttpCode(202)
  async receive(@Body() body: WebhookDto) {
    if (typeof body.data.orderId !== 'string' || body.data.orderId === '') {
      throw new BadRequestException('data.orderId must be a non-empty string');
    }

    // The unique index on event_id decides who wins. No "check first, insert later",
    // so two simultaneous deliveries cannot both insert.
    const result = await pool.query(
      `INSERT INTO events (event_id, type, payload, attempt_limit)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (event_id) DO NOTHING`,
      [body.eventId, body.type, JSON.stringify(body), MAX_ATTEMPTS],
    );

    return {
      eventId: body.eventId,
      status: 'accepted',
      duplicate: result.rowCount === 0,
    };
  }
}