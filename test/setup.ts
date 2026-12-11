import 'reflect-metadata';
import { Logger } from '@nestjs/common';

// Keep test output readable; expected errors are asserted, not printed.
Logger.overrideLogger(false);
