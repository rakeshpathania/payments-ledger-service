import { balanceDelta, MAX_AMOUNT, parseAmount } from '../../src/common/money';
import { canonicalJson } from '../../src/common/canonical-json';

describe('parseAmount', () => {
  it('accepts positive integer strings, including values beyond 2^53', () => {
    expect(parseAmount('1')).toBe(1n);
    expect(parseAmount('9007199254740993')).toBe(9007199254740993n);
    expect(parseAmount(MAX_AMOUNT.toString())).toBe(MAX_AMOUNT);
  });

  it.each(['0', '-5', '1.5', '01', '1e3', '', ' 12', '99999999999999999999'])('rejects %p', (raw) => {
    expect(() => parseAmount(raw)).toThrow();
  });

  it('rejects values above the BIGINT maximum', () => {
    expect(() => parseAmount('9223372036854775808')).toThrow(/too large/);
  });
});

describe('balanceDelta', () => {
  it('adds on the normal side and subtracts on the other', () => {
    expect(balanceDelta('debit', 'debit', 100n)).toBe(100n);
    expect(balanceDelta('debit', 'credit', 100n)).toBe(-100n);
    expect(balanceDelta('credit', 'credit', 100n)).toBe(100n);
    expect(balanceDelta('credit', 'debit', 100n)).toBe(-100n);
  });
});

describe('canonicalJson', () => {
  it('ignores key order at every level', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(
      canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
  });

  it('drops undefined values like JSON.stringify does', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it('keeps array order significant', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});
