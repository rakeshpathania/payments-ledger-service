import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { IdempotencyService } from './idempotency/idempotency.service';
import { OutboxRelay } from './outbox/outbox-relay';
import { WEBHOOK_FETCH, WebhookDispatcher } from './webhooks/webhook-dispatcher';

@Module({
  imports: [ConfigModule, DatabaseModule],
  providers: [OutboxRelay, WebhookDispatcher, IdempotencyService, { provide: WEBHOOK_FETCH, useValue: fetch }],
  exports: [OutboxRelay, WebhookDispatcher, IdempotencyService],
})
export class WorkerModule {}
