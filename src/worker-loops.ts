import { Logger } from '@nestjs/common';
import type { AppConfig } from './config/config';
import { IdempotencyService } from './idempotency/idempotency.service';
import { OutboxRelay } from './outbox/outbox-relay';
import { WebhookDispatcher } from './webhooks/webhook-dispatcher';

const log = new Logger('Worker');

/** Runs task every intervalMs, never overlapping with itself, until stop() is called. */
function loop(name: string, intervalMs: number, task: () => Promise<unknown>): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const tick = () => {
    running = task()
      .catch((err) => log.error(`${name} failed: ${(err as Error).message}`))
      .then(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  };
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}

export interface WorkerServices {
  relay: OutboxRelay;
  dispatcher: WebhookDispatcher;
  idem: IdempotencyService;
}

/**
 * Starts the outbox relay, webhook dispatch and idempotency purge loops. Returns a
 * function that stops them and waits for in-flight work to finish.
 */
export function startWorkerLoops(config: AppConfig, { relay, dispatcher, idem }: WorkerServices): () => Promise<void> {
  const stops = [
    loop('outbox relay', config.outbox.pollMs, async () => {
      while ((await relay.runOnce()) === config.outbox.batchSize) {
        /* drain a backlog without waiting */
      }
    }),
    loop('webhook dispatch', config.outbox.pollMs, () => dispatcher.runOnce()),
    loop('idempotency purge', 3_600_000, async () => {
      const n = await idem.purgeExpired();
      if (n) log.log(`purged ${n} expired idempotency keys`);
    }),
  ];
  log.log('worker started');
  return async () => {
    await Promise.all(stops.map((s) => s()));
  };
}
