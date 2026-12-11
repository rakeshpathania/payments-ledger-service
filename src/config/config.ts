export const APP_CONFIG = Symbol('APP_CONFIG');

export interface AppConfig {
  port: number;
  databaseUrl: string;
  /** API key -> client id. Every request is attributed to a client, and idempotency keys are scoped per client. */
  apiKeys: Map<string, string>;
  idempotencyTtlHours: number;
  outbox: { pollMs: number; batchSize: number };
  webhooks: {
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
    timeoutMs: number;
    leaseMs: number;
    batchSize: number;
    /** Allow targets on private or loopback addresses. Off by default to block SSRF; on for local development. */
    allowPrivateTargets: boolean;
  };
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 1): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}`);
  return n;
}

/** API_KEYS="billing-service:key1,payouts-service:key2". */
export function parseApiKeys(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = pair.indexOf(':');
    const client = pair.slice(0, i).trim();
    const key = pair.slice(i + 1).trim();
    if (i <= 0 || !key) throw new Error('API_KEYS entries must look like client-id:key');
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(client)) throw new Error(`invalid client id "${client}" in API_KEYS`);
    if (key.length < 16) throw new Error(`API key for "${client}" must be at least 16 characters`);
    map.set(key, client);
  }
  if (map.size === 0) throw new Error('API_KEYS must list at least one client-id:key pair');
  return map;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    port: int(env, 'PORT', 3000),
    databaseUrl: env.DATABASE_URL ?? 'postgres://ledger:ledger@localhost:5432/ledger',
    apiKeys: parseApiKeys(env.API_KEYS ?? 'dev-client:dev-key-0123456789'),
    idempotencyTtlHours: int(env, 'IDEMPOTENCY_TTL_HOURS', 24),
    outbox: { pollMs: int(env, 'OUTBOX_POLL_MS', 500), batchSize: int(env, 'OUTBOX_BATCH_SIZE', 100) },
    webhooks: {
      maxAttempts: int(env, 'WEBHOOK_MAX_ATTEMPTS', 8),
      baseDelayMs: int(env, 'WEBHOOK_BASE_DELAY_MS', 10_000, 0),
      maxDelayMs: int(env, 'WEBHOOK_MAX_DELAY_MS', 3_600_000),
      timeoutMs: int(env, 'WEBHOOK_TIMEOUT_MS', 10_000),
      leaseMs: int(env, 'WEBHOOK_LEASE_MS', 60_000),
      batchSize: int(env, 'WEBHOOK_BATCH_SIZE', 20),
      allowPrivateTargets: env.WEBHOOK_ALLOW_PRIVATE_TARGETS === 'true',
    },
  };
}
