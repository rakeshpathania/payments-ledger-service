import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { balanceDelta, Direction, parseAmount } from '../common/money';
import { asPgError, CHECK_VIOLATION, UNIQUE_VIOLATION } from '../common/pg-errors';
import { Db } from '../database/db';
import { writeOutboxEvent } from '../outbox/outbox';
import type { CreateAccountDto, EntryLineDto } from './dto';

export interface Account {
  id: string;
  name: string;
  type: string;
  currency: string;
  normalSide: Direction;
  allowNegative: boolean;
  balance: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
}

export interface Entry {
  id: string;
  accountId: string;
  currency: string;
  direction: Direction;
  amount: string;
}

export interface Transaction {
  id: string;
  description: string;
  metadata: Record<string, unknown>;
  reversesTransactionId: string | null;
  clientId: string;
  postedAt: Date;
  entries: Entry[];
}

const ACCOUNT_SELECT = `SELECT id, name, type, currency, normal_side AS "normalSide", allow_negative AS "allowNegative",
  balance::text AS balance, metadata, created_at AS "createdAt" FROM accounts`;

interface Line {
  accountId: string;
  direction: Direction;
  amount: bigint;
}

@Injectable()
export class LedgerService {
  constructor(private readonly db: Db) {}

  async createAccount(c: PoolClient, dto: CreateAccountDto): Promise<Account> {
    const { rows } = await c.query<{ id: string }>(
      'INSERT INTO accounts (name, type, currency, allow_negative, metadata) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [dto.name, dto.type, dto.currency, dto.allowNegative ?? false, dto.metadata ?? {}],
    );
    const account = (await this.findAccount(c, rows[0].id))!;
    await writeOutboxEvent(c, 'account.created', account.id, account);
    return account;
  }

  async getAccount(id: string): Promise<Account> {
    const account = await this.findAccount(this.db.pool, id);
    if (!account) throw new NotFoundException('account not found');
    return account;
  }

  async listAccountEntries(accountId: string, limit: number, before?: string) {
    await this.getAccount(accountId);
    const { rows } = await this.db.pool.query(
      `SELECT e.id::text, e.transaction_id AS "transactionId", e.direction, e.amount::text AS amount,
              e.currency, t.description, e.created_at AS "createdAt"
         FROM entries e JOIN transactions t ON t.id = e.transaction_id
        WHERE e.account_id = $1 AND ($3::bigint IS NULL OR e.id < $3::bigint)
        ORDER BY e.id DESC LIMIT $2`,
      [accountId, limit, before ?? null],
    );
    return { items: rows, nextCursor: rows.length === limit ? rows[rows.length - 1].id : null };
  }

  async getTransaction(id: string): Promise<Transaction> {
    const tx = await this.findTransaction(this.db.pool, id);
    if (!tx) throw new NotFoundException('transaction not found');
    return tx;
  }

  /**
   * Posts a balanced journal transaction. Validation here gives clear errors; the
   * database enforces the same rules again (deferred balance trigger, currency
   * foreign key, overdraft CHECK) so a bug here can't corrupt the ledger.
   */
  async post(
    c: PoolClient,
    clientId: string,
    input: { description?: string; metadata?: Record<string, unknown>; entries: EntryLineDto[]; reverses?: string },
  ): Promise<Transaction> {
    const lines: Line[] = input.entries.map((e) => ({ accountId: e.accountId, direction: e.direction, amount: parseAmount(e.amount) }));
    const accounts = await this.loadAccounts(c, lines.map((l) => l.accountId));
    this.assertBalanced(lines, accounts);

    let txId: string;
    try {
      const { rows } = await c.query<{ id: string }>(
        'INSERT INTO transactions (description, metadata, reverses_transaction_id, client_id) VALUES ($1, $2, $3, $4) RETURNING id',
        [input.description ?? '', input.metadata ?? {}, input.reverses ?? null, clientId],
      );
      txId = rows[0].id;
    } catch (err) {
      if (asPgError(err).code === UNIQUE_VIOLATION) throw new ConflictException('this transaction has already been reversed');
      throw err;
    }

    await c.query(
      `INSERT INTO entries (transaction_id, account_id, currency, direction, amount)
       SELECT $1, a, cur, d, amt FROM unnest($2::uuid[], $3::char(3)[], $4::text[], $5::bigint[]) AS u(a, cur, d, amt)`,
      [
        txId,
        lines.map((l) => l.accountId),
        lines.map((l) => accounts.get(l.accountId)!.currency),
        lines.map((l) => l.direction),
        lines.map((l) => l.amount.toString()),
      ],
    );

    // Net change per account, applied in id order so concurrent transactions lock rows in the
    // same order and can't deadlock. The CHECK constraint rejects an overdraft atomically.
    const deltas = new Map<string, bigint>();
    for (const l of lines) {
      const acct = accounts.get(l.accountId)!;
      deltas.set(l.accountId, (deltas.get(l.accountId) ?? 0n) + balanceDelta(acct.normalSide, l.direction, l.amount));
    }
    for (const accountId of [...deltas.keys()].sort()) {
      const delta = deltas.get(accountId)!;
      if (delta === 0n) continue;
      try {
        await c.query('UPDATE accounts SET balance = balance + $2::bigint WHERE id = $1', [accountId, delta.toString()]);
      } catch (err) {
        const pg = asPgError(err);
        if (pg.code === CHECK_VIOLATION && pg.constraint === 'accounts_no_overdraft') {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'insufficient_funds',
            message: `account ${accountId} has insufficient funds`,
            accountId,
          });
        }
        throw err;
      }
    }

    const tx = (await this.findTransaction(c, txId))!;
    await writeOutboxEvent(c, 'transaction.posted', tx.id, tx);
    return tx;
  }

  /** Posts the mirror image of a transaction. A transaction can be reversed once. */
  async reverse(c: PoolClient, clientId: string, id: string, description?: string): Promise<Transaction> {
    const original = await this.findTransaction(c, id);
    if (!original) throw new NotFoundException('transaction not found');
    if (original.reversesTransactionId) throw new UnprocessableEntityException('a reversal cannot itself be reversed');
    return this.post(c, clientId, {
      description: description ?? `Reversal of ${original.id}`,
      metadata: { reversal: true },
      reverses: original.id,
      entries: original.entries.map((e) => ({
        accountId: e.accountId,
        direction: e.direction === 'debit' ? 'credit' : 'debit',
        amount: e.amount,
      })),
    });
  }

  /** Two independent checks: every transaction balances, and cached balances equal the sum of entries. */
  async integrity() {
    const unbalanced = await this.db.pool.query(
      `SELECT transaction_id AS "transactionId", currency,
              sum(CASE WHEN direction = 'debit' THEN amount ELSE -amount END)::text AS difference
         FROM entries GROUP BY transaction_id, currency
       HAVING sum(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) <> 0`,
    );
    const mismatched = await this.db.pool.query(
      `SELECT a.id AS "accountId", a.balance::text AS cached, COALESCE(s.total, 0)::text AS computed
         FROM accounts a
         LEFT JOIN (
           SELECT e.account_id,
                  sum(CASE WHEN e.direction = a2.normal_side THEN e.amount ELSE -e.amount END) AS total
             FROM entries e JOIN accounts a2 ON a2.id = e.account_id
            GROUP BY e.account_id
         ) s ON s.account_id = a.id
        WHERE a.balance <> COALESCE(s.total, 0)`,
    );
    const totals = await this.db.pool.query(
      `SELECT currency,
              sum(CASE WHEN direction = 'debit' THEN amount ELSE 0 END)::text AS debits,
              sum(CASE WHEN direction = 'credit' THEN amount ELSE 0 END)::text AS credits
         FROM entries GROUP BY currency ORDER BY currency`,
    );
    return {
      ok: unbalanced.rowCount === 0 && mismatched.rowCount === 0,
      totals: totals.rows,
      unbalancedTransactions: unbalanced.rows,
      balanceMismatches: mismatched.rows,
    };
  }

  private assertBalanced(lines: Line[], accounts: Map<string, Account>): void {
    const net = new Map<string, bigint>();
    for (const l of lines) {
      const cur = accounts.get(l.accountId)!.currency;
      net.set(cur, (net.get(cur) ?? 0n) + (l.direction === 'debit' ? l.amount : -l.amount));
    }
    for (const [currency, diff] of net) {
      if (diff !== 0n) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'unbalanced_transaction',
          message: `debits and credits differ by ${diff < 0n ? -diff : diff} in ${currency}`,
        });
      }
    }
  }

  private async loadAccounts(c: PoolClient, ids: string[]): Promise<Map<string, Account>> {
    const unique = [...new Set(ids)];
    const { rows } = await c.query<Account>(`${ACCOUNT_SELECT} WHERE id = ANY($1::uuid[])`, [unique]);
    const map = new Map(rows.map((a) => [a.id, a]));
    const missing = unique.filter((id) => !map.has(id));
    if (missing.length) throw new UnprocessableEntityException(`unknown account(s): ${missing.join(', ')}`);
    return map;
  }

  private async findAccount(q: Pick<PoolClient, 'query'>, id: string): Promise<Account | undefined> {
    const { rows } = await q.query<Account>(`${ACCOUNT_SELECT} WHERE id = $1`, [id]);
    return rows[0];
  }

  private async findTransaction(q: Pick<PoolClient, 'query'>, id: string): Promise<Transaction | undefined> {
    const { rows } = await q.query<Omit<Transaction, 'entries'>>(
      `SELECT id, description, metadata, reverses_transaction_id AS "reversesTransactionId",
              client_id AS "clientId", posted_at AS "postedAt"
         FROM transactions WHERE id = $1`,
      [id],
    );
    if (!rows[0]) return undefined;
    const entries = await q.query<Entry>(
      `SELECT id::text, account_id AS "accountId", currency, direction, amount::text AS amount
         FROM entries WHERE transaction_id = $1 ORDER BY id`,
      [id],
    );
    return { ...rows[0], entries: entries.rows };
  }

  /**
   * Moves value between two accounts on the same side of the balance sheet: the source
   * balance goes down and the destination balance goes up by the same amount. Between
   * two customer wallets (liabilities) that is a debit to the source and a credit to the
   * destination; between two asset accounts it is the other way round.
   */
  async transfer(
    c: PoolClient,
    clientId: string,
    dto: { fromAccountId: string; toAccountId: string; amount: string; description?: string; metadata?: Record<string, unknown> },
  ): Promise<Transaction> {
    if (dto.fromAccountId === dto.toAccountId) throw new BadRequestException('fromAccountId and toAccountId must differ');
    const accounts = await this.loadAccounts(c, [dto.fromAccountId, dto.toAccountId]);
    const from = accounts.get(dto.fromAccountId)!;
    const to = accounts.get(dto.toAccountId)!;
    if (from.currency !== to.currency) {
      throw new UnprocessableEntityException(`currency mismatch: ${from.currency} -> ${to.currency}`);
    }
    if (from.normalSide !== to.normalSide) {
      throw new UnprocessableEntityException(
        `a transfer needs two ${from.normalSide}-normal accounts; post a journal transaction with explicit lines instead`,
      );
    }
    const opposite: Direction = from.normalSide === 'debit' ? 'credit' : 'debit';
    return this.post(c, clientId, {
      description: dto.description ?? 'Transfer',
      metadata: dto.metadata,
      entries: [
        { accountId: from.id, direction: opposite, amount: dto.amount },
        { accountId: to.id, direction: to.normalSide, amount: dto.amount },
      ],
    });
  }
}
