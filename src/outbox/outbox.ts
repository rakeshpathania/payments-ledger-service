import type { PoolClient } from 'pg';

export type EventType = 'account.created' | 'transaction.posted';
export const EVENT_TYPES: EventType[] = ['account.created', 'transaction.posted'];

/** Writes an event in the caller's transaction. It is published only if that transaction commits. */
export async function writeOutboxEvent(
  client: PoolClient,
  type: EventType,
  aggregateId: string,
  payload: unknown,
): Promise<void> {
  await client.query('INSERT INTO outbox_events (event_type, aggregate_id, payload) VALUES ($1, $2, $3)', [
    type,
    aggregateId,
    JSON.stringify(payload),
  ]);
}
