import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';

export const PG_POOL = Symbol('PG_POOL');

@Injectable()
export class Db {
  constructor(@Inject(PG_POOL) readonly pool: Pool) {}

  /** Runs fn in a READ COMMITTED transaction; rolls back on any error. */
  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
