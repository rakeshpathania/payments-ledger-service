import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { LandingController } from './demo/landing.controller';
import { HealthController } from './health/health.controller';
import { LedgerModule } from './ledger/ledger.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [ConfigModule, DatabaseModule, LedgerModule, WebhooksModule],
  controllers: [HealthController, LandingController],
})
export class AppModule {}
