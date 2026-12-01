import { assertValidConfig, makeConfig, utcDay } from './config.js';
import type { ContractMeta, EngineState, Mode, ProfileConfig } from './types.js';

const MODES: readonly Mode[] = ['LIVE', 'EXIT_ONLY', 'OFF', 'DEMO', 'STOPPING'];

export interface CreateStateOptions {
  nowMs: number;
  config?: ProfileConfig;
  mode?: Mode;
  contracts?: ContractMeta[];
}

export function createInitialState(options: CreateStateOptions): EngineState {
  const config = options.config ?? makeConfig();
  const nowMs = options.nowMs;
  const contracts: Record<string, ContractMeta> = {};
  for (const contract of options.contracts ?? []) {
    contracts[contract.ticker] = { ...contract };
  }
  return {
    schemaVersion: 1,
    config,
    mode: options.mode ?? 'LIVE',
    riskHalted: false,
    recoveryRequired: false,
    day: {
      dayUtc: utcDay(nowMs),
      filledBuysToday: 0,
      grossBuySpendTodayCents: 0
    },
    baselines: {
      D_cents: config.openingCashCents,
      E0_cents: config.openingEquityCents
    },
    cashCents: config.openingCashCents,
    externalNetFlowCents: 0,
    netLiquidationCents: null,
    contracts,
    books: {},
    streams: {},
    lastPrices: {},
    arms: {},
    cooldowns: {},
    orders: {},
    positions: {},
    seenTradeIds: {},
    seenBookIds: {},
    seenFillIds: {},
    audit: [],
    next: {
      order: 1,
      intent: 1,
      command: 1,
      audit: 1,
      fill: 1
    },
    lastNowMs: nowMs
  };
}

export function cloneState(state: EngineState): EngineState {
  return structuredClone(state);
}

export function assertStateShape(state: unknown): asserts state is EngineState {
  if (typeof state !== 'object' || state === null) {
    throw new Error('Invalid state: expected an object');
  }
  const candidate = state as Partial<EngineState>;
  if (candidate.schemaVersion !== 1) {
    throw new Error(`Unsupported state schemaVersion: ${String(candidate.schemaVersion)}`);
  }
  if (!candidate.config || typeof candidate.config !== 'object') {
    throw new Error('Invalid state: missing config');
  }
  assertValidConfig(candidate.config as ProfileConfig);
  if (typeof candidate.cashCents !== 'number' || !Number.isInteger(candidate.cashCents)) {
    throw new Error('Invalid state: cashCents must be an integer');
  }
  if (candidate.cashCents < 0) {
    throw new Error('Invalid state: cashCents cannot be negative');
  }
  if (candidate.mode === undefined || !MODES.includes(candidate.mode)) {
    throw new Error(`Invalid state: unsupported mode ${String(candidate.mode)}`);
  }
  if (typeof candidate.riskHalted !== 'boolean' || typeof candidate.recoveryRequired !== 'boolean') {
    throw new Error('Invalid state: riskHalted/recoveryRequired must be booleans');
  }
  if (!candidate.positions || !candidate.orders || !candidate.books) {
    throw new Error('Invalid state: missing ledger maps');
  }
  if (!candidate.next || !candidate.baselines || !candidate.day) {
    throw new Error('Invalid state: missing counters or baselines');
  }
  if (
    !Number.isInteger(candidate.baselines.D_cents) ||
    candidate.baselines.D_cents < 0 ||
    !Number.isInteger(candidate.baselines.E0_cents) ||
    candidate.baselines.E0_cents < 0
  ) {
    throw new Error('Invalid state: baselines must be non-negative integers');
  }
  if (
    typeof candidate.day.dayUtc !== 'string' ||
    !Number.isInteger(candidate.day.filledBuysToday) ||
    candidate.day.filledBuysToday < 0 ||
    !Number.isInteger(candidate.day.grossBuySpendTodayCents) ||
    candidate.day.grossBuySpendTodayCents < 0
  ) {
    throw new Error('Invalid state: malformed day counters');
  }
  if (!Number.isInteger(candidate.externalNetFlowCents)) {
    throw new Error('Invalid state: externalNetFlowCents must be an integer');
  }
  const netLiquidation = candidate.netLiquidationCents;
  if (netLiquidation === undefined) {
    throw new Error('Invalid state: netLiquidationCents is missing');
  }
  if (netLiquidation !== null && (!Number.isInteger(netLiquidation) || netLiquidation < 0)) {
    throw new Error('Invalid state: netLiquidationCents must be null or a non-negative integer');
  }
}
