import { INestApplication, INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Client } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/bootstrap';
import { migrate } from '../../src/database/migrate';
import { WorkerModule } from '../../src/worker.module';

/** A superuser connection to the server, used only to create the test database. */
const ADMIN_URL = process.env.E2E_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const DB_NAME = process.env.E2E_DB_NAME ?? 'ledger_e2e';

const u = new URL(ADMIN_URL);
u.pathname = `/${DB_NAME}`;
export const DATABASE_URL = u.toString();

export const API_KEY = 'e2e-key-0123456789abcdef';
export const OTHER_KEY = 'e2e-other-key-0123456789';

// The config is read when the Nest modules start, so set it before anything is created.
Object.assign(process.env, {
  DATABASE_URL,
  API_KEYS: `e2e-client:${API_KEY},other-client:${OTHER_KEY}`,
  WEBHOOK_ALLOW_PRIVATE_TARGETS: 'true', // the test receiver listens on 127.0.0.1
  WEBHOOK_BASE_DELAY_MS: '0', // retry straight away in tests
  WEBHOOK_MAX_ATTEMPTS: '3',
  WEBHOOK_TIMEOUT_MS: '2000',
});

export async function resetDatabase(): Promise<void> {
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } finally {
    await admin.end();
  }
  await migrate(DATABASE_URL, () => undefined);
}

export async function createApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = configureApp(moduleRef.createNestApplication());
  await app.init();
  return app;
}

export async function createWorker(): Promise<INestApplicationContext> {
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
  return moduleRef.init();
}

let keySeq = 0;
export const newKey = () => `key-${Date.now()}-${++keySeq}`;

/** A POST with the API key and a fresh (or given) Idempotency-Key. */
export function write(app: INestApplication, path: string, body: object, key = newKey(), apiKey = API_KEY) {
  return request(app.getHttpServer()).post(path).set('x-api-key', apiKey).set('idempotency-key', key).send(body);
}

export function read(app: INestApplication, path: string) {
  return request(app.getHttpServer()).get(path).set('x-api-key', API_KEY);
}

export async function account(
  app: INestApplication,
  type: string,
  opts: { currency?: string; allowNegative?: boolean; name?: string } = {},
): Promise<{ id: string; balance: string; normalSide: string }> {
  const res = await write(app, '/accounts', {
    name: opts.name ?? `${type} account`,
    type,
    currency: opts.currency ?? 'USD',
    ...(opts.allowNegative ? { allowNegative: true } : {}),
  });
  if (res.status !== 201) throw new Error(`account create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function balance(app: INestApplication, id: string): Promise<string> {
  return (await read(app, `/accounts/${id}`)).body.balance;
}

export interface Received {
  headers: IncomingMessage['headers'];
  body: string;
}

/** A local HTTP server that records webhook calls and answers with the next queued status (default 200). */
export async function webhookReceiver() {
  const received: Received[] = [];
  const statuses: number[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.statusCode = statuses.shift() ?? 200;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hooks`,
    received,
    failNext: (...codes: number[]) => statuses.push(...codes),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
