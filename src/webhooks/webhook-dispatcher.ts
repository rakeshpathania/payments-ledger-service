import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { Db } from '../database/db';
import { backoffDelayMs } from './backoff';
import { SIGNATURE_HEADER, signPayload } from './signature';
import { assertSafeWebhookUrl } from './url-guard';

interface ClaimedDelivery {
  id: string;
  attempts: number;
  url: string;
  secret: string;
  active: boolean;
  event_id: string;
  event_type: string;
  payload: unknown;
  created_at: Date;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<{ status: number }>;

export const WEBHOOK_FETCH = Symbol('WEBHOOK_FETCH');

/**
 * Delivers pending webhooks with at-least-once semantics.
 *
 * Claiming sets a short lease (locked_until) and counts the attempt in one statement, so a
 * worker that crashes mid-delivery loses only its lease, and two workers never send the
 * same delivery at the same time. The HTTP call happens outside any transaction.
 * Failures back off exponentially; after maxAttempts a delivery is marked dead and can be
 * retried by hand through the API.
 */
@Injectable()
export class WebhookDispatcher {
  private readonly logger = new Logger(WebhookDispatcher.name);

  constructor(
    private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(WEBHOOK_FETCH) private readonly fetchImpl: FetchLike,
  ) {}

  async runOnce(): Promise<{ delivered: number; failed: number; dead: number }> {
    const cfg = this.config.webhooks;
    const { rows } = await this.db.pool.query<ClaimedDelivery>(
      `WITH due AS (
         SELECT id FROM webhook_deliveries
          WHERE status = 'pending' AND next_attempt_at <= now()
            AND (locked_until IS NULL OR locked_until < now())
          ORDER BY next_attempt_at
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE webhook_deliveries d
          SET locked_until = now() + make_interval(secs => $2::double precision / 1000), attempts = d.attempts + 1
         FROM due, webhook_endpoints e, outbox_events o
        WHERE d.id = due.id AND e.id = d.endpoint_id AND o.id = d.event_id
       RETURNING d.id::text, d.attempts, e.url, e.secret, e.active, o.id::text AS event_id, o.event_type, o.payload, o.created_at`,
      [cfg.batchSize, cfg.leaseMs],
    );

    const outcome = { delivered: 0, failed: 0, dead: 0 };
    await Promise.all(
      rows.map(async (d) => {
        const result = await this.send(d);
        if (result.ok) {
          outcome.delivered++;
          await this.db.pool.query(
            `UPDATE webhook_deliveries SET status = 'delivered', delivered_at = now(), locked_until = NULL,
                    last_status_code = $2, last_error = NULL WHERE id = $1`,
            [d.id, result.status],
          );
          return;
        }
        const dead = !d.active || d.attempts >= cfg.maxAttempts;
        dead ? outcome.dead++ : outcome.failed++;
        const delay = backoffDelayMs(d.attempts, cfg.baseDelayMs, cfg.maxDelayMs);
        await this.db.pool.query(
          `UPDATE webhook_deliveries
              SET status = $2, locked_until = NULL, last_status_code = $3, last_error = $4,
                  next_attempt_at = now() + make_interval(secs => $5::double precision / 1000)
            WHERE id = $1`,
          [d.id, dead ? 'dead' : 'pending', result.status ?? null, result.error.slice(0, 500), delay],
        );
        if (dead) this.logger.warn(`delivery ${d.id} (event ${d.event_id}) is dead after ${d.attempts} attempts`);
      }),
    );
    return outcome;
  }

  private async send(d: ClaimedDelivery): Promise<{ ok: true; status: number } | { ok: false; status?: number; error: string }> {
    if (!d.active) return { ok: false, error: 'endpoint disabled' };
    try {
      await assertSafeWebhookUrl(d.url, this.config.webhooks.allowPrivateTargets);
    } catch (err) {
      return { ok: false, error: `blocked: ${(err as Error).message}` };
    }
    const body = JSON.stringify({ id: `evt_${d.event_id}`, type: d.event_type, createdAt: d.created_at, data: d.payload });
    try {
      const res = await this.fetchImpl(d.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'payments-ledger-webhooks/1.0',
          'ledger-event-id': `evt_${d.event_id}`,
          [SIGNATURE_HEADER]: signPayload(body, d.secret),
        },
        body,
        redirect: 'manual', // a redirect could point at an internal address
        signal: AbortSignal.timeout(this.config.webhooks.timeoutMs),
      });
      if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: (err as Error).name === 'TimeoutError' ? 'timed out' : (err as Error).message };
    }
  }
}
