import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { APP_CONFIG, AppConfig } from '../config/config';

export interface ClientRequest extends Request {
  clientId?: string;
}

const digest = (s: string) => createHash('sha256').update(s).digest();

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<ClientRequest>();
    const key = req.header('x-api-key');
    if (!key) throw new UnauthorizedException('missing x-api-key header');
    // Compare fixed-length digests so neither length nor content leaks through timing.
    const given = digest(key);
    for (const [allowed, clientId] of this.config.apiKeys) {
      if (timingSafeEqual(given, digest(allowed))) {
        req.clientId = clientId;
        return true;
      }
    }
    throw new UnauthorizedException('invalid API key');
  }
}

export const ClientId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const req = ctx.switchToHttp().getRequest<ClientRequest>();
  if (!req.clientId) throw new UnauthorizedException();
  return req.clientId;
});
