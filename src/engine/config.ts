import type { ProfileConfig } from './types.js';

/**
 * Authoritative mock profile from assessment page 2. Derived amounts:
 *   1% of D ($500)  = $5.00 = 500c
 *   5% of E0 ($500) = $25.00 = 2500c
 *   20% of E0       = $100.00 = 10000c
 *   2% of E0        = $10.00 = 1000c
 */
export const DEFAULT_CONFIG: Readonly<ProfileConfig> = Object.freeze({
  openingCashCents: 50000,
  openingEquityCents: 50000,
  maxBuyDebitCents: 500,
  lossHaltCents: 2500,
  totalExposureCapCents: 10000,
  perGameExposureCapCents: 1000,
  maxContractSlots: 20,
  maxFilledBuyOrdersPerDay: 100,
  armWindowMs: 60000,
  cooldownMs: 60000,
  maxTradeAgeMs: 2000,
  maxBookAgeMs: 2000,
  feeCentsPerContract: 1,
  dailyGrossSpendCapCents: 10000,
  exitRetryDelayMs: 2000
});

export function makeConfig(overrides: Partial<ProfileConfig> = {}): ProfileConfig {
  const config: ProfileConfig = { ...DEFAULT_CONFIG, ...overrides };
  assertValidConfig(config);
  return config;
}

export function assertValidConfig(config: ProfileConfig): void {
  const integerFields: Array<keyof ProfileConfig> = [
    'openingCashCents',
    'openingEquityCents',
    'maxBuyDebitCents',
    'lossHaltCents',
    'totalExposureCapCents',
    'perGameExposureCapCents',
    'maxContractSlots',
    'maxFilledBuyOrdersPerDay',
    'armWindowMs',
    'cooldownMs',
    'maxTradeAgeMs',
    'maxBookAgeMs',
    'feeCentsPerContract',
    'dailyGrossSpendCapCents',
    'exitRetryDelayMs'
  ];
  for (const field of integerFields) {
    const value = config[field];
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`Invalid config.${field}: expected a non-negative integer, got ${value}`);
    }
  }
  if (config.feeCentsPerContract > 100) {
    throw new Error('Config fee cannot exceed the 100c contract notional');
  }
}

/** Local UTC day key, e.g. "2026-01-15". */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function maxBuyLimitForDay(D_cents: number): number {
  // 1% of frozen D, integer cents, no floating point drift.
  return Math.max(0, Math.floor(D_cents / 100));
}

export const SYSTEM_CLOCK = { now: () => Date.now() } as const;
