import { Controller, Get, Header, Req } from '@nestjs/common';
import type { Request } from 'express';
import { renderLanding } from './landing';

/** GET / : a short page with copy-paste examples, for people opening the demo URL. No API key needed. */
@Controller()
export class LandingController {
  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  index(@Req() req: Request): string {
    return renderLanding(
      {
        title: 'Payments Ledger Service',
        tagline:
          'A double-entry ledger API in whole cents, with idempotency keys, an outbox and signed webhooks. The database itself refuses unbalanced transactions, edits to history and overdrafts. NestJS and PostgreSQL.',
        repo: 'https://github.com/rakeshpathania/payments-ledger-service',
        sections: [
          {
            heading: 'Set up',
            text: 'The demo API key below is public. The examples use jq, and RUN keeps your idempotency keys apart from other visitors.',
            code: `BASE={{BASE}}; KEY={{KEY}}; RUN=$(date +%s)-$RANDOM
api() { curl -s "$BASE$1" -H "x-api-key: $KEY" -H 'content-type: application/json' "\${@:2}"; }`,
          },
          {
            heading: '1. Open a bank account and a customer wallet',
            code: `BANK=$(api /accounts -H "idempotency-key: $RUN-bank" -d '{"name":"Bank","type":"asset","currency":"USD"}' | jq -r .id)
WALLET=$(api /accounts -H "idempotency-key: $RUN-wallet" -d '{"name":"Alice wallet","type":"liability","currency":"USD"}' | jq -r .id)`,
          },
          {
            heading: '2. Deposit $25.00, then send the same request again',
            text: 'The second call returns the first response with Idempotent-Replayed: true. The money moves once.',
            code: `DEPOSIT="{\\"description\\":\\"Deposit\\",\\"entries\\":[{\\"accountId\\":\\"$BANK\\",\\"direction\\":\\"debit\\",\\"amount\\":\\"2500\\"},{\\"accountId\\":\\"$WALLET\\",\\"direction\\":\\"credit\\",\\"amount\\":\\"2500\\"}]}"
api /transactions -H "idempotency-key: $RUN-dep" -d "$DEPOSIT"
curl -si "$BASE/transactions" -H "x-api-key: $KEY" -H "idempotency-key: $RUN-dep" -H 'content-type: application/json' -d "$DEPOSIT" | grep -i idempotent-replayed
api /accounts/$WALLET | jq '{name, balance}'`,
          },
          {
            heading: '3. Try to overspend',
            text: 'Paying out $40.00 from a $25.00 wallet is refused with 422 insufficient_funds.',
            code: `api /transactions -H "idempotency-key: $RUN-pay" -d "{\\"description\\":\\"Payout\\",\\"entries\\":[{\\"accountId\\":\\"$WALLET\\",\\"direction\\":\\"debit\\",\\"amount\\":\\"4000\\"},{\\"accountId\\":\\"$BANK\\",\\"direction\\":\\"credit\\",\\"amount\\":\\"4000\\"}]}"`,
          },
          {
            heading: '4. Check the books',
            text: 'Every transaction balances, and every cached balance matches its entries.',
            code: `api /ledger/integrity`,
          },
          {
            heading: 'Webhooks',
            text: 'Register any public HTTPS URL (for example from a request-catcher site) and the background worker sends signed transaction.posted events, retrying with growing delays.',
            code: `api /webhook-endpoints -d '{"url":"https://example.com/your-catcher","eventTypes":["*"]}'
api /webhook-deliveries`,
          },
        ],
      },
      req,
    );
  }
}
