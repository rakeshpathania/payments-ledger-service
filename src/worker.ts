import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from './config/config';
import { IdempotencyService } from './idempotency/idempotency.service';
import { OutboxRelay } from './outbox/outbox-relay';
import { WebhookDispatcher } from './webhooks/webhook-dispatcher';
import { startWorkerLoops } from './worker-loops';
import { WorkerModule } from './worker.module';

const log = new Logger('Worker');

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const stop = startWorkerLoops(config, {
    relay: app.get(OutboxRelay),
    dispatcher: app.get(WebhookDispatcher),
    idem: app.get(IdempotencyService),
  });

  const shutdown = async (signal: string) => {
    log.log(`${signal}: finishing in-flight work`);
    await stop();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void main();
