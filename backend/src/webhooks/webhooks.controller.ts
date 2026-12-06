import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
} from '@nestjs/common';
import { WebhookDto } from './webhook.dto';
import { ingestEvent } from './ingest';

const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS ?? 5);

@Controller('webhooks')
export class WebhooksController {
  @Post()
  @HttpCode(202)
  async receive(@Body() body: WebhookDto) {
    if (typeof body.data.orderId !== 'string' || body.data.orderId === '') {
      throw new BadRequestException('data.orderId must be a non-empty string');
    }

    const isNew = await ingestEvent(body, MAX_ATTEMPTS);

    return {
      eventId: body.eventId,
      status: 'accepted',
      duplicate: !isNew,
    };
  }
}