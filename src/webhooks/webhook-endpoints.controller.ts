import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ArrayMaxSize, ArrayMinSize, IsIn, IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';
import { ApiKeyGuard } from '../common/api-key.guard';
import { APP_CONFIG, AppConfig } from '../config/config';
import { Db } from '../database/db';
import { EVENT_TYPES } from '../outbox/outbox';
import { newWebhookSecret } from './signature';
import { assertSafeWebhookUrl } from './url-guard';

class CreateEndpointDto {
  @IsString()
  @MaxLength(2000)
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] })
  url: string;

  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsIn([...EVENT_TYPES, '*'], { each: true })
  eventTypes: string[];
}

class DeliveriesQuery {
  @IsOptional()
  @IsIn(['pending', 'delivered', 'dead'])
  status?: string;
}

@Controller()
@UseGuards(ApiKeyGuard)
export class WebhookEndpointsController {
  constructor(
    private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Returns the signing secret once. Store it; it is not shown again. */
  @Post('webhook-endpoints')
  async create(@Body() dto: CreateEndpointDto) {
    try {
      await assertSafeWebhookUrl(dto.url, this.config.webhooks.allowPrivateTargets);
    } catch (err) {
      throw new BadRequestException(`url rejected: ${(err as Error).message}`);
    }
    const secret = newWebhookSecret();
    const { rows } = await this.db.pool.query(
      `INSERT INTO webhook_endpoints (url, secret, event_types) VALUES ($1, $2, $3)
       RETURNING id, url, event_types AS "eventTypes", active, created_at AS "createdAt"`,
      [dto.url, secret, dto.eventTypes],
    );
    return { ...rows[0], secret };
  }

  @Get('webhook-endpoints')
  async list() {
    const { rows } = await this.db.pool.query(
      `SELECT id, url, event_types AS "eventTypes", active, created_at AS "createdAt"
         FROM webhook_endpoints ORDER BY created_at`,
    );
    return { items: rows };
  }

  /** Disables an endpoint. Pending deliveries to it stop; history is kept. */
  @Delete('webhook-endpoints/:id')
  @HttpCode(204)
  async disable(@Param('id', ParseUUIDPipe) id: string) {
    const { rowCount } = await this.db.pool.query('UPDATE webhook_endpoints SET active = false WHERE id = $1', [id]);
    if (!rowCount) throw new NotFoundException('endpoint not found');
  }

  @Get('webhook-deliveries')
  async deliveries(@Query() q: DeliveriesQuery) {
    const { rows } = await this.db.pool.query(
      `SELECT d.id::text, d.endpoint_id AS "endpointId", d.event_id::text AS "eventId", o.event_type AS "eventType",
              d.status, d.attempts, d.next_attempt_at AS "nextAttemptAt", d.last_status_code AS "lastStatusCode",
              d.last_error AS "lastError", d.delivered_at AS "deliveredAt"
         FROM webhook_deliveries d JOIN outbox_events o ON o.id = d.event_id
        WHERE ($1::text IS NULL OR d.status = $1)
        ORDER BY d.id DESC LIMIT 200`,
      [q.status ?? null],
    );
    return { items: rows };
  }

  /** Puts a dead (or pending) delivery back in the queue with a fresh attempt budget. */
  @Post('webhook-deliveries/:id/retry')
  @HttpCode(202)
  async retry(@Param('id', ParseIntPipe) id: number) {
    const { rows } = await this.db.pool.query(
      `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(), locked_until = NULL
        WHERE id = $1 AND status <> 'delivered' RETURNING id::text, status`,
      [id],
    );
    if (!rows[0]) throw new NotFoundException('no undelivered delivery with that id');
    return rows[0];
  }
}
