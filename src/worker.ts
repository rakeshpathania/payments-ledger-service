import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from './config/config';
import { IdempotencyService } from './idempotency/idempotency.service';
import { OutboxRelay } from './outbox/outbox-relay';
import { WebhookDispatcher } from './webhooks/webhook-dispatcher';
import { WorkerModule } from './worker.module';

const log = new Logger('Worker');

/** Runs task every intervalMs, never overlapping with itself, until stop() is called. */
function loop(name: string, intervalMs: number, task: () => Promise<unknown>) {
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

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const relay = app.get(OutboxRelay);
  const dispatcher = app.get(WebhookDispatcher);
  const idem = app.get(IdempotencyService);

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

  const shutdown = async (signal: string) => {
    log.log(`${signal}: finishing in-flight work`);
    await Promise.all(stops.map((s) => s()));
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void main();
