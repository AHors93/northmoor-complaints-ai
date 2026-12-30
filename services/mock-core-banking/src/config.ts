import { join } from 'node:path';
import { AppError } from '@northmoor/shared';
import { z } from 'zod';
import type { Behaviour } from './domain/behaviour.ts';

const rate = z.coerce.number().min(0).max(1);

const configSchema = z
  .object({
    CORE_BANKING_PORT: z.coerce.number().int().min(0).max(65_535).default(8085),
    CORE_BANKING_HOST: z.string().default('127.0.0.1'),
    CORE_BANKING_DATA_DIR: z.string().default(join(import.meta.dirname, '../../../data/generated')),
    CORE_BANKING_RATE_LIMIT: z.coerce.number().positive().default(5),
    CORE_BANKING_SLOW_RATE: rate.default(0.02),
    CORE_BANKING_SLOW_MIN_MS: z.coerce.number().int().nonnegative().default(2000),
    CORE_BANKING_SLOW_MAX_MS: z.coerce.number().int().nonnegative().default(5000),
    CORE_BANKING_FAULT_RATE: rate.default(0.01),
    /** Fixes the sequence of slow responses and faults, so a run can be replayed. */
    CORE_BANKING_SEED: z.coerce.number().int().nonnegative().default(42),
  })
  .refine((c) => c.CORE_BANKING_SLOW_MIN_MS <= c.CORE_BANKING_SLOW_MAX_MS, {
    message: 'CORE_BANKING_SLOW_MIN_MS must not exceed CORE_BANKING_SLOW_MAX_MS',
  })
  .refine((c) => c.CORE_BANKING_SLOW_RATE + c.CORE_BANKING_FAULT_RATE <= 1, {
    message: 'The slow and fault rates must add up to at most 1',
  });

export interface MockConfig {
  readonly port: number;
  readonly host: string;
  readonly dataDir: string;
  readonly seed: number;
  readonly behaviour: Behaviour;
}

export function loadMockConfig(env: Readonly<Record<string, string | undefined>>): MockConfig {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    throw new AppError(
      `Invalid core banking config: ${parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', ')}`,
      { code: 'CONFIG_INVALID', retryable: false },
    );
  }
  const c = parsed.data;
  return {
    port: c.CORE_BANKING_PORT,
    host: c.CORE_BANKING_HOST,
    dataDir: c.CORE_BANKING_DATA_DIR,
    seed: c.CORE_BANKING_SEED,
    behaviour: {
      rateLimitPerSecond: c.CORE_BANKING_RATE_LIMIT,
      slowRate: c.CORE_BANKING_SLOW_RATE,
      slowMinMs: c.CORE_BANKING_SLOW_MIN_MS,
      slowMaxMs: c.CORE_BANKING_SLOW_MAX_MS,
      faultRate: c.CORE_BANKING_FAULT_RATE,
    },
  };
}
