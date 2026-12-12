import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AllInOneModule } from './all-in-one.module';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { loadConfig } from './config/config';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  // RUN_WORKER_IN_API=true also runs the worker loops in this process (single-instance demo hosting).
  const allInOne = process.env.RUN_WORKER_IN_API === 'true';
  const app = configureApp(await NestFactory.create(allInOne ? AllInOneModule : AppModule));
  await app.listen(config.port);
  Logger.log(`listening on :${config.port}${allInOne ? ' (worker running in this process)' : ''}`, 'Bootstrap');
}

void bootstrap();
