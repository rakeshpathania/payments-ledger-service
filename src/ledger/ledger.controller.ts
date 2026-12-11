import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiKeyGuard, ClientId, ClientRequest } from '../common/api-key.guard';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { CreateAccountDto, PageQuery, PostTransactionDto, ReverseDto, TransferDto } from './dto';
import { LedgerService } from './ledger.service';

/**
 * Every write goes through IdempotencyService: send an Idempotency-Key header and a retry
 * of the same request returns the original response instead of moving money twice.
 */
@Controller()
@UseGuards(ApiKeyGuard)
export class LedgerController {
  constructor(
    private readonly ledger: LedgerService,
    private readonly idem: IdempotencyService,
  ) {}

  @Post('accounts')
  createAccount(@Req() req: ClientRequest, @Res() res: Response, @Body() dto: CreateAccountDto, @Headers('idempotency-key') key?: string) {
    return this.idempotent(req, res, key, async (c) => ({ status: 201, body: await this.ledger.createAccount(c, dto) }));
  }

  @Get('accounts/:id')
  getAccount(@Param('id', ParseUUIDPipe) id: string) {
    return this.ledger.getAccount(id);
  }

  @Get('accounts/:id/entries')
  entries(@Param('id', ParseUUIDPipe) id: string, @Query() q: PageQuery) {
    return this.ledger.listAccountEntries(id, q.limit, q.before);
  }

  @Post('transactions')
  post(
    @Req() req: ClientRequest,
    @Res() res: Response,
    @ClientId() clientId: string,
    @Body() dto: PostTransactionDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotent(req, res, key, async (c) => ({ status: 201, body: await this.ledger.post(c, clientId, dto) }));
  }

  @Post('transfers')
  transfer(
    @Req() req: ClientRequest,
    @Res() res: Response,
    @ClientId() clientId: string,
    @Body() dto: TransferDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotent(req, res, key, async (c) => ({ status: 201, body: await this.ledger.transfer(c, clientId, dto) }));
  }

  @Get('transactions/:id')
  getTransaction(@Param('id', ParseUUIDPipe) id: string) {
    return this.ledger.getTransaction(id);
  }

  @Post('transactions/:id/reverse')
  reverse(
    @Req() req: ClientRequest,
    @Res() res: Response,
    @ClientId() clientId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseDto,
    @Headers('idempotency-key') key?: string,
  ) {
    return this.idempotent(req, res, key, async (c) => ({
      status: 201,
      body: await this.ledger.reverse(c, clientId, id, dto.description),
    }));
  }

  @Get('ledger/integrity')
  integrity() {
    return this.ledger.integrity();
  }

  private async idempotent(
    req: ClientRequest,
    res: Response,
    key: string | undefined,
    work: Parameters<IdempotencyService['execute']>[1],
  ): Promise<void> {
    const result = await this.idem.execute(
      { clientId: req.clientId!, key, method: req.method, path: req.path, body: req.body },
      work,
    );
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  }
}
