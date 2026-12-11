import { backoffDelayMs } from '../../src/webhooks/backoff';
import { newWebhookSecret, signPayload, verifySignature } from '../../src/webhooks/signature';
import { assertSafeWebhookUrl, isPrivateAddress } from '../../src/webhooks/url-guard';

describe('backoffDelayMs', () => {
  it('doubles per attempt and stays inside [d/2, d]', () => {
    expect(backoffDelayMs(1, 1000, 1e9, () => 0)).toBe(500);
    expect(backoffDelayMs(1, 1000, 1e9, () => 1)).toBe(1000);
    expect(backoffDelayMs(3, 1000, 1e9, () => 1)).toBe(4000);
    expect(backoffDelayMs(3, 1000, 1e9, () => 0)).toBe(2000);
  });

  it('caps at the maximum delay', () => {
    expect(backoffDelayMs(30, 1000, 60_000, () => 1)).toBe(60_000);
  });
});

describe('webhook signatures', () => {
  const secret = newWebhookSecret();
  const body = JSON.stringify({ id: 'evt_1', type: 'transaction.posted' });

  it('verifies a fresh signature', () => {
    expect(verifySignature(body, signPayload(body, secret), secret)).toBe(true);
  });

  it('rejects a changed body, a wrong secret and a missing header', () => {
    const header = signPayload(body, secret);
    expect(verifySignature(body + ' ', header, secret)).toBe(false);
    expect(verifySignature(body, header, newWebhookSecret())).toBe(false);
    expect(verifySignature(body, undefined, secret)).toBe(false);
    expect(verifySignature(body, 't=abc,v1=00', secret)).toBe(false);
  });

  it('rejects a timestamp outside the tolerance window (replay)', () => {
    const now = 1_800_000_000;
    const old = signPayload(body, secret, now - 301);
    expect(verifySignature(body, old, secret, 300, now)).toBe(false);
    expect(verifySignature(body, signPayload(body, secret, now - 299), secret, 300, now)).toBe(true);
  });
});

describe('url guard', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '0.0.0.0'])(
    'treats %s as private',
    (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('treats %s as public', (ip) =>
    expect(isPrivateAddress(ip)).toBe(false),
  );

  it('rejects private literal hosts, bad schemes and credentials', async () => {
    await expect(assertSafeWebhookUrl('http://127.0.0.1:8080/hook', false)).rejects.toThrow(/private/);
    await expect(assertSafeWebhookUrl('http://[::1]/hook', false)).rejects.toThrow(/private/);
    await expect(assertSafeWebhookUrl('http://169.254.169.254/latest', false)).rejects.toThrow(/private/);
    await expect(assertSafeWebhookUrl('ftp://example.com/x', false)).rejects.toThrow(/http/);
    await expect(assertSafeWebhookUrl('https://user:pw@example.com/x', false)).rejects.toThrow(/credentials/);
    await expect(assertSafeWebhookUrl('not a url', false)).rejects.toThrow(/valid/);
  });

  it('accepts a public literal address, and private ones when explicitly allowed', async () => {
    await expect(assertSafeWebhookUrl('https://8.8.8.8/hook', false)).resolves.toBeInstanceOf(URL);
    await expect(assertSafeWebhookUrl('http://127.0.0.1:8080/hook', true)).resolves.toBeInstanceOf(URL);
  });
});
