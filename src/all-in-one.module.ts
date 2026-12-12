import { BeforeApplicationShutdown, Inject, Injectable, Module, OnApplicationBootstrap } from '@nestjs/common';
import { AppModule } from './app.module';
import { APP_CONFIG, AppConfig } from './config/config';
import { IdempotencyService } from './idempotency/idempotency.service';
import { OutboxRelay } from './outbox/outbox-relay';
import { WebhookDispatcher } from './webhooks/webhook-dispatcher';
import { startWorkerLoops } from './worker-loops';
import { WorkerModule } from './worker.module';

/** Runs the worker loops for as long as the API process is up. */
@Injectable()
class InProcessWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private stop?: () => Promise<void>;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly relay: OutboxRelay,
    private readonly dispatcher: WebhookDispatcher,
    private readonly idem: IdempotencyService,
  ) {}

  onApplicationBootstrap(): void {
    this.stop = startWorkerLoops(this.config, { relay: this.relay, dispatcher: this.dispatcher, idem: this.idem });
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop?.();
  }
}

/**
 * The API and the worker in one process. Only for single-instance hosting, such as a
 * free demo where background workers aren't available. In production run them apart.
 */
@Module({ imports: [AppModule, WorkerModule], providers: [InProcessWorker] })
export class AllInOneModule {}
