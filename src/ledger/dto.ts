import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumberString,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { AMOUNT_PATTERN, Direction } from '../common/money';

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

const CURRENCY = /^[A-Z]{3}$/;
const AMOUNT_MESSAGE = 'amount must be a positive integer in minor units, as a string (e.g. "1250" for 12.50)';

export class CreateAccountDto {
  @IsString()
  @Length(1, 200)
  name: string;

  @IsIn(ACCOUNT_TYPES)
  type: AccountType;

  @Matches(CURRENCY, { message: 'currency must be an ISO 4217 code such as USD' })
  currency: string;

  /** Allow the balance to go below zero (for example, a funding or clearing account). */
  @IsOptional()
  @IsBoolean()
  allowNegative?: boolean;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

export class EntryLineDto {
  @IsUUID()
  accountId: string;

  @IsIn(['debit', 'credit'])
  direction: Direction;

  @Matches(AMOUNT_PATTERN, { message: AMOUNT_MESSAGE })
  amount: string;
}

export class PostTransactionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;

  @ValidateNested({ each: true })
  @Type(() => EntryLineDto)
  @ArrayMinSize(2)
  @ArrayMaxSize(100)
  entries: EntryLineDto[];
}

export class TransferDto {
  @IsUUID()
  fromAccountId: string;

  @IsUUID()
  toAccountId: string;

  @Matches(AMOUNT_PATTERN, { message: AMOUNT_MESSAGE })
  amount: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

export class ReverseDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class PageQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit = 50;

  @IsOptional()
  @IsNumberString({ no_symbols: true })
  before?: string;
}
