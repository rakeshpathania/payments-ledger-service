import { loadConfig, parseApiKeys } from '../../src/config/config';

describe('config', () => {
  it('parses API keys into key -> client', () => {
    const map = parseApiKeys('billing:aaaaaaaaaaaaaaaa, payouts:bbbbbbbbbbbbbbbb');
    expect(map.get('aaaaaaaaaaaaaaaa')).toBe('billing');
    expect(map.get('bbbbbbbbbbbbbbbb')).toBe('payouts');
  });

  it.each(['', 'nokey', ':aaaaaaaaaaaaaaaa', 'billing:short', 'bad id:aaaaaaaaaaaaaaaa'])('rejects API_KEYS=%p', (raw) => {
    expect(() => parseApiKeys(raw)).toThrow();
  });

  it('applies defaults and validates numbers', () => {
    const cfg = loadConfig({});
    expect(cfg.port).toBe(3000);
    expect(cfg.webhooks.maxAttempts).toBe(8);
    expect(cfg.webhooks.allowPrivateTargets).toBe(false);
    expect(() => loadConfig({ WEBHOOK_MAX_ATTEMPTS: '0' })).toThrow(/WEBHOOK_MAX_ATTEMPTS/);
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/PORT/);
    expect(loadConfig({ WEBHOOK_BASE_DELAY_MS: '0' }).webhooks.baseDelayMs).toBe(0);
  });
});
