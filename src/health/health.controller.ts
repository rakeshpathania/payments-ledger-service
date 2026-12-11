import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../database/db';

@Controller('health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get()
  async check() {
    try {
      const { rows } = await this.pool.query<{ backlog: number; dead: number }>(
        `SELECT (SELECT count(*) FROM outbox_events WHERE published_at IS NULL)::int AS backlog,
                (SELECT count(*) FROM webhook_deliveries WHERE status = 'dead')::int AS dead`,
      );
      return { status: 'ok', outboxBacklog: rows[0].backlog, deadDeliveries: rows[0].dead };
    } catch {
      throw new ServiceUnavailableException({ status: 'error', db: 'unreachable' });
    }
  }
}
