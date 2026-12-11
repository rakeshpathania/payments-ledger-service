import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { Db } from '../database/db';

/**
 * Turns committed outbox events into one delivery row per subscribed endpoint.
 * FOR UPDATE SKIP LOCKED lets several workers run at once without taking the same events.
 */
@Injectable()
export class OutboxRelay {
  constructor(
    private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async runOnce(): Promise<number> {
    return this.db.transaction(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT id FROM outbox_events WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [this.config.outbox.batchSize],
      );
      if (rows.length === 0) return 0;
      const ids = rows.map((r) => r.id);
      await c.query(
        `INSERT INTO webhook_deliveries (endpoint_id, event_id)
         SELECT e.id, o.id
           FROM outbox_events o
           JOIN webhook_endpoints e ON e.active AND (o.event_type = ANY(e.event_types) OR '*' = ANY(e.event_types))
          WHERE o.id = ANY($1::bigint[])
         ON CONFLICT (endpoint_id, event_id) DO NOTHING`,
        [ids],
      );
      await c.query('UPDATE outbox_events SET published_at = now() WHERE id = ANY($1::bigint[])', [ids]);
      return ids.length;
    });
  }
}
