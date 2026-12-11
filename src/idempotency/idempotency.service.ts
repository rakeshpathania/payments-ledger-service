import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { canonicalJson } from '../common/canonical-json';
import { APP_CONFIG, AppConfig } from '../config/config';
import { Db } from '../database/db';

export interface IdempotentRequest {
  clientId: string;
  key: string | undefined;
  method: string;
  path: string;
  body: unknown;
}

export interface StoredResponse {
  status: number;
  body: unknown;
  replayed: boolean;
}

const KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

/**
 * Stripe-style idempotency keys, built on one database transaction:
 *
 * 1. INSERT the key. If another request with the same key is still running, Postgres
 *    makes this INSERT wait for it, so two concurrent retries never both do the work.
 * 2. If the key already exists, replay its stored response (or reject a different body).
 * 3. Otherwise do the work and store the response in the same transaction. The ledger
 *    write and the stored response commit together or not at all.
 *
 * Client errors (4xx, such as insufficient funds) are stored and replayed too: the work is
 * rolled back to a savepoint, but the key keeps the answer. Unexpected errors roll back
 * everything, including the key, so the client can safely retry.
 */
@Injectable()
export class IdempotencyService {
  constructor(
    private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  static requestHash(method: string, path: string, body: unknown): string {
    return createHash('sha256').update(`${method.toUpperCase()} ${path}\n${canonicalJson(body ?? null)}`).digest('hex');
  }

  async execute(
    req: IdempotentRequest,
    work: (client: PoolClient) => Promise<{ status: number; body: unknown }>,
  ): Promise<StoredResponse> {
    if (req.key === undefined) throw new BadRequestException('Idempotency-Key header is required');
    if (!KEY_PATTERN.test(req.key)) throw new BadRequestException('Idempotency-Key must be 1-255 visible ASCII characters');
    const hash = IdempotencyService.requestHash(req.method, req.path, req.body);

    return this.db.transaction(async (c) => {
      const claimed = await c.query(
        `INSERT INTO idempotency_keys (client_id, key, request_method, request_path, request_hash)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
        [req.clientId, req.key, req.method, req.path, hash],
      );
      if (!claimed.rowCount) {
        const { rows } = await c.query<{ request_hash: string; response_status: number; response_body: unknown }>(
          'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE client_id = $1 AND key = $2',
          [req.clientId, req.key],
        );
        const prior = rows[0];
        if (prior.request_hash !== hash) {
          throw new UnprocessableEntityException('this Idempotency-Key was already used with a different request');
        }
        return { status: prior.response_status, body: prior.response_body, replayed: true };
      }

      await c.query('SAVEPOINT idempotent_work');
      let result: { status: number; body: unknown };
      try {
        result = await work(c);
      } catch (err) {
        if (!(err instanceof HttpException) || err.getStatus() >= 500) throw err;
        await c.query('ROLLBACK TO SAVEPOINT idempotent_work');
        const response = err.getResponse();
        result = { status: err.getStatus(), body: typeof response === 'string' ? { message: response } : response };
      }
      await c.query('UPDATE idempotency_keys SET response_status = $3, response_body = $4 WHERE client_id = $1 AND key = $2', [
        req.clientId,
        req.key,
        result.status,
        JSON.stringify(result.body),
      ]);
      return { ...result, replayed: false };
    });
  }

  /** Deletes keys older than the TTL. Run by the worker. */
  async purgeExpired(): Promise<number> {
    const { rowCount } = await this.db.pool.query(
      'DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1)',
      [this.config.idempotencyTtlHours],
    );
    return rowCount ?? 0;
  }
}
