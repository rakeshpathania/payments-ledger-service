/** Amounts are integer minor units (cents). They travel as decimal strings so no float or 2^53 limit applies. */
export const MAX_AMOUNT = 9_223_372_036_854_775_807n; // Postgres BIGINT

export const AMOUNT_PATTERN = /^[1-9][0-9]{0,18}$/;

export function parseAmount(raw: string): bigint {
  if (!AMOUNT_PATTERN.test(raw)) throw new Error(`invalid amount "${raw}"`);
  const n = BigInt(raw);
  if (n > MAX_AMOUNT) throw new Error(`amount ${raw} is too large`);
  return n;
}

export type Direction = 'debit' | 'credit';

/** Change to an account's normal-side balance when a line hits it. */
export function balanceDelta(normalSide: Direction, direction: Direction, amount: bigint): bigint {
  return normalSide === direction ? amount : -amount;
}
