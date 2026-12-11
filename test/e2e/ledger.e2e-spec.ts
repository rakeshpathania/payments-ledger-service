import { INestApplication, INestApplicationContext } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';
import { IdempotencyService } from '../../src/idempotency/idempotency.service';
import { OutboxRelay } from '../../src/outbox/outbox-relay';
import { verifySignature } from '../../src/webhooks/signature';
import { WebhookDispatcher } from '../../src/webhooks/webhook-dispatcher';
import {
  account,
  API_KEY,
  balance,
  createApp,
  createWorker,
  DATABASE_URL,
  newKey,
  OTHER_KEY,
  read,
  resetDatabase,
  webhookReceiver,
  write,
} from './helpers';

let app: INestApplication;
let worker: INestApplicationContext;
let sql: Client;

beforeAll(async () => {
  await resetDatabase();
  app = await createApp();
  worker = await createWorker();
  sql = new Client({ connectionString: DATABASE_URL });
  await sql.connect();
});

afterAll(async () => {
  await sql?.end();
  await worker?.close();
  await app?.close();
});

/** A wallet (liability) funded from a bank (asset) account. */
async function fundedWallet(amount: string) {
  const bank = await account(app, 'asset', { name: 'Bank' });
  const wallet = await account(app, 'liability', { name: 'Customer wallet' });
  const res = await write(app, '/transactions', {
    description: 'Deposit',
    entries: [
      { accountId: bank.id, direction: 'debit', amount },
      { accountId: wallet.id, direction: 'credit', amount },
    ],
  });
  expect(res.status).toBe(201);
  return { bank, wallet, deposit: res.body };
}

describe('authentication and idempotency', () => {
  it('rejects requests without a valid API key', async () => {
    await request(app.getHttpServer()).get('/ledger/integrity').expect(401);
    await request(app.getHttpServer()).get('/ledger/integrity').set('x-api-key', 'wrong-key-0123456789').expect(401);
  });

  it('requires an Idempotency-Key on writes', async () => {
    const res = await request(app.getHttpServer())
      .post('/accounts')
      .set('x-api-key', API_KEY)
      .send({ name: 'x', type: 'asset', currency: 'USD' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Idempotency-Key/);
  });

  it('replays the stored response for a retried request', async () => {
    const key = newKey();
    const body = { name: 'Ops cash', type: 'asset', currency: 'USD' };
    const first = await write(app, '/accounts', body, key);
    const second = await write(app, '/accounts', body, key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(first.headers['idempotent-replayed']).toBeUndefined();
  });

  it('treats key order in the body as the same request', async () => {
    const key = newKey();
    const a = await write(app, '/accounts', { name: 'Fees', type: 'revenue', currency: 'USD' }, key);
    const b = await write(app, '/accounts', { currency: 'USD', type: 'revenue', name: 'Fees' }, key);
    expect(b.body.id).toBe(a.body.id);
  });

  it('rejects a reused key with a different body', async () => {
    const key = newKey();
    await write(app, '/accounts', { name: 'A', type: 'asset', currency: 'USD' }, key).expect(201);
    const res = await write(app, '/accounts', { name: 'B', type: 'asset', currency: 'USD' }, key);
    expect(res.status).toBe(422);
  });

  it('scopes keys per client', async () => {
    const key = newKey();
    const body = { name: 'Shared key', type: 'asset', currency: 'USD' };
    const mine = await write(app, '/accounts', body, key);
    const theirs = await write(app, '/accounts', body, key, OTHER_KEY);
    expect(theirs.status).toBe(201);
    expect(theirs.body.id).not.toBe(mine.body.id);
  });

  it('runs concurrent requests with the same key exactly once', async () => {
    const { wallet } = await fundedWallet('1000');
    const other = await account(app, 'liability');
    const key = newKey();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => write(app, '/transfers', { fromAccountId: wallet.id, toAccountId: other.id, amount: '100' }, key)),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(results.filter((r) => r.headers['idempotent-replayed'] !== 'true')).toHaveLength(1);
    expect(await balance(app, wallet.id)).toBe('900');
    expect(await balance(app, other.id)).toBe('100');
  });
});

describe('posting', () => {
  it('posts a balanced transaction and updates both balances', async () => {
    const { bank, wallet, deposit } = await fundedWallet('2500');
    expect(deposit.entries).toHaveLength(2);
    expect(await balance(app, bank.id)).toBe('2500');
    expect(await balance(app, wallet.id)).toBe('2500');
    const got = await read(app, `/transactions/${deposit.id}`);
    expect(got.body.id).toBe(deposit.id);
  });

  it('handles amounts beyond the float-safe range exactly', async () => {
    const { wallet } = await fundedWallet('9007199254740993');
    expect(await balance(app, wallet.id)).toBe('9007199254740993');
  });

  it('rejects an unbalanced transaction', async () => {
    const bank = await account(app, 'asset');
    const wallet = await account(app, 'liability');
    const res = await write(app, '/transactions', {
      entries: [
        { accountId: bank.id, direction: 'debit', amount: '100' },
        { accountId: wallet.id, direction: 'credit', amount: '99' },
      ],
    });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('unbalanced_transaction');
  });

  it('rejects lines that balance only across currencies', async () => {
    const usd = await account(app, 'asset', { currency: 'USD' });
    const eur = await account(app, 'liability', { currency: 'EUR' });
    const res = await write(app, '/transactions', {
      entries: [
        { accountId: usd.id, direction: 'debit', amount: '100' },
        { accountId: eur.id, direction: 'credit', amount: '100' },
      ],
    });
    expect(res.status).toBe(422);
  });

  it('validates amounts as positive integer strings', async () => {
    const bank = await account(app, 'asset');
    const wallet = await account(app, 'liability');
    for (const amount of ['0', '-1', '10.5', 100]) {
      const res = await write(app, '/transactions', {
        entries: [
          { accountId: bank.id, direction: 'debit', amount },
          { accountId: wallet.id, direction: 'credit', amount },
        ],
      });
      expect(res.status).toBe(400);
    }
  });

  it('refuses an overdraft and stores that answer for the key', async () => {
    const { wallet } = await fundedWallet('50');
    const other = await account(app, 'liability');
    const key = newKey();
    const body = { fromAccountId: wallet.id, toAccountId: other.id, amount: '51' };
    const res = await write(app, '/transfers', body, key);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('insufficient_funds');
    expect(res.body.accountId).toBe(wallet.id);
    const again = await write(app, '/transfers', body, key);
    expect(again.status).toBe(422);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(await balance(app, wallet.id)).toBe('50');
  });

  it('allows a negative balance only where the account permits it', async () => {
    const clearing = await account(app, 'liability', { allowNegative: true });
    const wallet = await account(app, 'liability');
    const res = await write(app, '/transfers', { fromAccountId: clearing.id, toAccountId: wallet.id, amount: '700' });
    expect(res.status).toBe(201);
    expect(await balance(app, clearing.id)).toBe('-700');
  });

  it('never overdraws under concurrent transfers and conserves the total', async () => {
    const { wallet } = await fundedWallet('1000');
    const dest = await account(app, 'liability');
    const results = await Promise.all(
      Array.from({ length: 20 }, () => write(app, '/transfers', { fromAccountId: wallet.id, toAccountId: dest.id, amount: '100' })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    expect(results.filter((r) => r.status === 422)).toHaveLength(10);
    expect(await balance(app, wallet.id)).toBe('0');
    expect(await balance(app, dest.id)).toBe('1000');
  });

  it('refuses transfers across currencies or balance-sheet sides', async () => {
    const usd = await account(app, 'liability', { currency: 'USD' });
    const eur = await account(app, 'liability', { currency: 'EUR' });
    const asset = await account(app, 'asset');
    expect((await write(app, '/transfers', { fromAccountId: usd.id, toAccountId: eur.id, amount: '1' })).status).toBe(422);
    expect((await write(app, '/transfers', { fromAccountId: usd.id, toAccountId: asset.id, amount: '1' })).status).toBe(422);
  });

  it('pages through an account\'s entries newest first', async () => {
    const { wallet } = await fundedWallet('300');
    const dest = await account(app, 'liability');
    for (let i = 0; i < 3; i++) {
      await write(app, '/transfers', { fromAccountId: wallet.id, toAccountId: dest.id, amount: '10' }).expect(201);
    }
    const page1 = await read(app, `/accounts/${wallet.id}/entries?limit=2`);
    expect(page1.body.items).toHaveLength(2);
    expect(page1.body.nextCursor).toBeTruthy();
    const page2 = await read(app, `/accounts/${wallet.id}/entries?limit=2&before=${page1.body.nextCursor}`);
    expect(page2.body.items).toHaveLength(2);
    const ids = [...page1.body.items, ...page2.body.items].map((e: { id: string }) => Number(e.id));
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    const page3 = await read(app, `/accounts/${wallet.id}/entries?limit=2&before=${page2.body.nextCursor}`);
    expect(page3.body.items).toHaveLength(0);
    expect(page3.body.nextCursor).toBeNull();
  });
});

describe('reversals', () => {
  it('reverses a transaction once and restores balances', async () => {
    const { bank, wallet, deposit } = await fundedWallet('400');
    const res = await write(app, `/transactions/${deposit.id}/reverse`, {});
    expect(res.status).toBe(201);
    expect(res.body.reversesTransactionId).toBe(deposit.id);
    expect(await balance(app, bank.id)).toBe('0');
    expect(await balance(app, wallet.id)).toBe('0');

    expect((await write(app, `/transactions/${deposit.id}/reverse`, {})).status).toBe(409);
    expect((await write(app, `/transactions/${res.body.id}/reverse`, {})).status).toBe(422);
  });

  it('refuses a reversal that would overdraw the account', async () => {
    const { wallet, deposit } = await fundedWallet('100');
    const dest = await account(app, 'liability');
    await write(app, '/transfers', { fromAccountId: wallet.id, toAccountId: dest.id, amount: '60' }).expect(201);
    const res = await write(app, `/transactions/${deposit.id}/reverse`, {});
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('insufficient_funds');
  });
});

describe('database guarantees (bypassing the API)', () => {
  async function expectSqlError(text: string, params: unknown[], code: string) {
    await sql.query('BEGIN');
    try {
      await sql.query(text, params);
      await sql.query('COMMIT');
      throw new Error('expected the statement to fail');
    } catch (err) {
      await sql.query('ROLLBACK');
      expect((err as { code?: string }).code).toBe(code);
    }
  }

  it('rejects an unbalanced transaction at commit', async () => {
    const bank = await account(app, 'asset');
    await expectSqlError(
      `WITH t AS (INSERT INTO transactions (client_id) VALUES ('sql') RETURNING id)
       INSERT INTO entries (transaction_id, account_id, currency, direction, amount) SELECT id, $1, 'USD', 'debit', 5 FROM t`,
      [bank.id],
      '23514',
    );
  });

  it('rejects an entry whose currency differs from its account', async () => {
    const bank = await account(app, 'asset', { currency: 'USD' });
    await expectSqlError(
      `WITH t AS (INSERT INTO transactions (client_id) VALUES ('sql') RETURNING id)
       INSERT INTO entries (transaction_id, account_id, currency, direction, amount) SELECT id, $1, 'EUR', 'debit', 5 FROM t`,
      [bank.id],
      '23503',
    );
  });

  it('blocks updates and deletes of posted entries and transactions', async () => {
    const { deposit } = await fundedWallet('10');
    await expectSqlError('UPDATE entries SET amount = 1 WHERE transaction_id = $1', [deposit.id], '42501');
    await expectSqlError('DELETE FROM entries WHERE transaction_id = $1', [deposit.id], '42501');
    await expectSqlError(`UPDATE transactions SET description = 'x' WHERE id = $1`, [deposit.id], '42501');
    await expectSqlError('TRUNCATE entries CASCADE', [], '42501');
  });

  it('blocks a negative balance on a non-negative account', async () => {
    const wallet = await account(app, 'liability');
    await expectSqlError('UPDATE accounts SET balance = -1 WHERE id = $1', [wallet.id], '23514');
  });

  it('reports a consistent ledger', async () => {
    const res = await read(app, '/ledger/integrity');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    for (const t of res.body.totals) expect(t.debits).toBe(t.credits);
  });
});

describe('outbox and webhooks', () => {
  let receiver: Awaited<ReturnType<typeof webhookReceiver>>;
  let relay: OutboxRelay;
  let dispatcher: WebhookDispatcher;
  let endpoint: { id: string; secret: string };

  const deliveries = async (status?: string) =>
    (await read(app, `/webhook-deliveries${status ? `?status=${status}` : ''}`)).body.items as Array<{
      id: string;
      status: string;
      attempts: number;
      lastStatusCode: number | null;
    }>;

  beforeAll(async () => {
    relay = worker.get(OutboxRelay);
    dispatcher = worker.get(WebhookDispatcher);
    receiver = await webhookReceiver();
    // Publish everything earlier tests wrote, before any endpoint exists.
    while ((await relay.runOnce()) > 0);
    const res = await write(app, '/webhook-endpoints', { url: receiver.url, eventTypes: ['transaction.posted'] });
    expect(res.status).toBe(201);
    expect(res.body.secret).toMatch(/^whsec_/);
    endpoint = res.body;
  });

  afterAll(async () => receiver?.close());

  beforeEach(() => {
    receiver.received.length = 0;
  });

  it('does not show the secret again when listing endpoints', async () => {
    const res = await read(app, '/webhook-endpoints');
    expect(res.body.items[0].secret).toBeUndefined();
  });

  it('rejects a non-http endpoint URL', async () => {
    const res = await write(app, '/webhook-endpoints', { url: 'ftp://example.com/x', eventTypes: ['*'] });
    expect(res.status).toBe(400);
  });

  it('delivers a signed event for a committed transaction', async () => {
    const { deposit } = await fundedWallet('75');
    expect(await relay.runOnce()).toBeGreaterThan(0);
    const out = await dispatcher.runOnce();
    expect(out.delivered).toBe(1);
    expect(receiver.received).toHaveLength(1);

    const { headers, body } = receiver.received[0];
    expect(verifySignature(body, headers['ledger-signature'] as string, endpoint.secret)).toBe(true);
    const event = JSON.parse(body);
    expect(event.type).toBe('transaction.posted');
    expect(event.data.id).toBe(deposit.id);
    expect(headers['ledger-event-id']).toBe(event.id);
    // account.created events were not subscribed to, so only the transaction is delivered.
    expect((await deliveries('pending')).length).toBe(0);
  });

  it('writes no event for a rolled-back request', async () => {
    const { wallet } = await fundedWallet('5');
    await relay.runOnce();
    await dispatcher.runOnce();
    receiver.received.length = 0;
    const dest = await account(app, 'liability');
    await write(app, '/transfers', { fromAccountId: wallet.id, toAccountId: dest.id, amount: '6' }).expect(422);
    expect(await relay.runOnce()).toBe(1); // only dest's account.created
    await dispatcher.runOnce();
    expect(receiver.received).toHaveLength(0);
  });

  it('retries a failed delivery with backoff and then succeeds', async () => {
    receiver.failNext(500);
    await fundedWallet('20');
    await relay.runOnce();
    expect((await dispatcher.runOnce()).failed).toBe(1);
    const [pending] = await deliveries('pending');
    expect(pending.attempts).toBe(1);
    expect(pending.lastStatusCode).toBe(500);
    expect((await dispatcher.runOnce()).delivered).toBe(1);
    expect(receiver.received).toHaveLength(2);
    expect(receiver.received[0].headers['ledger-event-id']).toBe(receiver.received[1].headers['ledger-event-id']);
  });

  it('marks a delivery dead after the last attempt and lets it be retried by hand', async () => {
    receiver.failNext(500, 503, 500);
    await fundedWallet('30');
    await relay.runOnce();
    await dispatcher.runOnce();
    await dispatcher.runOnce();
    expect((await dispatcher.runOnce()).dead).toBe(1);
    const [dead] = await deliveries('dead');
    expect(dead.attempts).toBe(3);

    const retry = await write(app, `/webhook-deliveries/${dead.id}/retry`, {});
    expect(retry.status).toBe(202);
    expect((await dispatcher.runOnce()).delivered).toBe(1);
    expect((await deliveries('dead')).length).toBe(0);
  });

  it('sends each delivery once even with two dispatchers running', async () => {
    for (let i = 0; i < 5; i++) await fundedWallet('1');
    await relay.runOnce();
    const second = worker.get(WebhookDispatcher);
    const [a, b] = await Promise.all([dispatcher.runOnce(), second.runOnce()]);
    expect(a.delivered + b.delivered).toBe(5);
    expect(receiver.received).toHaveLength(5);
    expect(new Set(receiver.received.map((r) => r.headers['ledger-event-id'])).size).toBe(5);
  });

  it('stops delivering to a disabled endpoint', async () => {
    await request(app.getHttpServer()).delete(`/webhook-endpoints/${endpoint.id}`).set('x-api-key', API_KEY).expect(204);
    await fundedWallet('2');
    await relay.runOnce();
    await dispatcher.runOnce();
    expect(receiver.received).toHaveLength(0);
  });
});

describe('maintenance', () => {
  it('purges idempotency keys older than the TTL', async () => {
    await sql.query(
      `INSERT INTO idempotency_keys (client_id, key, request_method, request_path, request_hash, created_at)
       VALUES ('e2e-client', 'old-key', 'POST', '/accounts', 'x', now() - interval '3 days')`,
    );
    expect(await worker.get(IdempotencyService).purgeExpired()).toBeGreaterThanOrEqual(1);
    const { rowCount } = await sql.query(`SELECT 1 FROM idempotency_keys WHERE key = 'old-key'`);
    expect(rowCount).toBe(0);
  });

  it('reports health with the outbox backlog', async () => {
    const res = await request(app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});
